import { Graph, Item, Seq, isBranchEnd, isLoop, isLoopEnd, isMerge, isRouter, isTrigger, parse } from "../src/dsl/graph.js";
import { DslNode, NodeId, NodeType, WorkflowDsl } from "../src/dsl/types.js";

export interface Matcher {
  role?: "trigger" | "router" | "loop" | "merge" | "loop_end" | "data_fetcher" | "code" | "prompt" | "set_variable" | "wait" | "piece" | "branch_end";
  /** Catalog id: piece "gmail.send_email", trigger "event_…" (a schedule is "event_scheduled_simple_001"). */
  nodeType?: string;
  name?: string;
}

export type Check =
  | { kind: "count"; match: Matcher; n?: number; min?: number; max?: number; label?: string }
  | { kind: "sequence"; path: Matcher[]; label?: string }
  /** Node inside a router branch selected by name regex, by a regex over that branch's conditions, or by being the default branch. */
  | { kind: "inBranch"; match: Matcher; branchName?: string; conditionPattern?: string; isDefault?: boolean; router?: Matcher; label?: string }
  | { kind: "branchSequence"; branchName: string; path: Matcher[]; label?: string }
  | { kind: "differentBranches"; a: Matcher; b: Matcher; label?: string }
  | { kind: "inLoopBody"; match: Matcher; label?: string }
  | { kind: "field"; match: Matcher; path: string; pattern: string; label?: string }
  | { kind: "routerBranches"; n: number; label?: string };

export function roleOf(n: DslNode): Matcher["role"] {
  if (isTrigger(n)) return "trigger";
  if (isLoop(n)) return "loop";
  if (isLoopEnd(n)) return "loop_end";
  if (isRouter(n)) return "router";
  if (isMerge(n)) return "merge";
  if (isBranchEnd(n)) return "branch_end";
  if (n.type === NodeType.DATA_FETCHER) return "data_fetcher";
  // A code step is the code.run_code piece action (an existing canvas code node, data.id code-node, counts too).
  if (n.executionInfo?.plugin?.id === "code" && n.executionInfo?.actionName === "run_code") return "code";
  if (n.executionInfo?.plugin || n.type === NodeType.ACTION) return "piece";
  return ({ [NodeId.CODE]: "code", [NodeId.PROMPT]: "prompt", [NodeId.SET_VARIABLE]: "set_variable", [NodeId.WAIT]: "wait" } as Record<string, Matcher["role"]>)[n.data?.id];
}

export function nodeTypeOf(n: DslNode): string {
  if (n.executionInfo?.plugin) return `${n.executionInfo.plugin.id}.${n.executionInfo.actionName}`;
  return n.data?.id;
}

export const matches = (n: DslNode | undefined, m: Matcher) =>
  !!n && (!m.role || roleOf(n) === m.role) && (!m.nodeType || nodeTypeOf(n) === m.nodeType) && (!m.name || new RegExp(m.name, "i").test(String(n.data?.name ?? "")));

/** Flattened text of a node's effective configuration, for regex checks. */
export function fieldValue(n: DslNode, path: string): string {
  const ei = n.executionInfo ?? {};
  const params = n.data?.parameters ?? {};
  const roots: Record<string, unknown> = {
    config: ei.config,
    executionInfo: ei,
    parameters: params,
    items: ei.items,
    conditions: ei.conditions ?? params.conditions,
    schedule: params.eventData?.simple_schedule?.scheduleConfig,
    auth: ei.auth,
  };
  const [root, ...rest] = path.split(".");
  let v: any = root in roots ? roots[root] : (ei.config ?? {})[root] ?? params[root];
  for (const k of rest) v = v?.[k];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : JSON.stringify(v ?? "");
}

interface Ctx {
  dsl: WorkflowDsl;
  g: Graph;
  mainLine: DslNode[];
  branches: { routerId: string; branchId: string; name: string; nodes: DslNode[]; seq: Seq }[];
  loopBodies: Set<string>;
}

function context(dsl: WorkflowDsl): Ctx {
  const p = parse(dsl);
  const g = new Graph(dsl);
  const branches: Ctx["branches"] = [];
  const loopBodies = new Set<string>();
  const flat = (seq: Seq): DslNode[] => seq.items.flatMap((it) => [g.node(it.id)!, ...(it.kind === "block" && it.convergenceId ? [g.node(it.convergenceId)!] : [])]);
  const deep = (items: Item[], insideLoop: boolean) => {
    for (const it of items) {
      if (it.kind !== "block") {
        if (insideLoop) loopBodies.add(it.id);
        continue;
      }
      if (insideLoop) loopBodies.add(it.id);
      const blockNode = g.node(it.id)!;
      for (const b of it.branches) {
        const brNodes: DslNode[] = [];
        const collect = (s: Seq) => {
          for (const x of s.items) {
            brNodes.push(g.node(x.id)!);
            if (x.kind === "block") x.branches.forEach((bb) => collect(bb.seq));
          }
          if (s.terminal === "branchEnd" && s.terminalNodeId) brNodes.push(g.node(s.terminalNodeId)!);
        };
        collect(b.seq);
        if (!isLoop(blockNode)) branches.push({ routerId: it.id, branchId: b.branchId, name: b.name, nodes: brNodes, seq: b.seq });
        deep(b.seq.items, insideLoop || isLoop(blockNode));
        if (isLoop(blockNode) || insideLoop) for (const n of brNodes) loopBodies.add(n.id);
      }
    }
  };
  deep(p.root.items, false);
  return { dsl, g, mainLine: flat(p.root), branches, loopBodies };
}

const subsequence = (nodes: DslNode[], path: Matcher[]) => {
  let i = 0;
  for (const n of nodes) if (i < path.length && matches(n, path[i])) i++;
  return i === path.length;
};

export function runCheck(dsl: WorkflowDsl, c: Check): boolean {
  let ctx: Ctx;
  try {
    ctx = context(dsl);
  } catch {
    return false;
  }
  const all = dsl.nodes ?? [];
  switch (c.kind) {
    case "count": {
      const k = all.filter((n) => matches(n, c.match)).length;
      return (c.n === undefined || k === c.n) && (c.min === undefined || k >= c.min) && (c.max === undefined || k <= c.max);
    }
    case "sequence":
      return subsequence(ctx.mainLine, c.path);
    case "inBranch":
      return ctx.branches.some((b) => {
        const router = ctx.g.node(b.routerId);
        const decl = (router?.executionInfo?.branches ?? []).find((x: any) => x.id === b.branchId);
        const cond = JSON.stringify(router?.executionInfo?.conditions?.[b.branchId] ?? "");
        return (
          (!c.branchName || new RegExp(c.branchName, "i").test(b.name)) &&
          (!c.conditionPattern || new RegExp(c.conditionPattern, "i").test(cond)) &&
          (c.isDefault === undefined || !!decl?.isDefault === c.isDefault || (c.isDefault && cond === '""')) &&
          (!c.router || matches(router, c.router)) &&
          b.nodes.some((n) => matches(n, c.match))
        );
      });
    case "branchSequence":
      return ctx.branches.some((b) => new RegExp(c.branchName, "i").test(b.name) && subsequence(b.nodes, c.path));
    case "differentBranches":
      return ctx.branches.some((ba) => ba.nodes.some((n) => matches(n, c.a)) && ctx.branches.some((bb) => bb !== ba && bb.routerId === ba.routerId && bb.nodes.some((n) => matches(n, c.b))));
    case "inLoopBody":
      return all.some((n) => ctx.loopBodies.has(n.id) && matches(n, c.match));
    case "field":
      return all.some((n) => matches(n, c.match) && new RegExp(c.pattern, "i").test(fieldValue(n, c.path)));
    case "routerBranches":
      return all.some((n) => isRouter(n) && (n.executionInfo?.branches?.length ?? 0) === c.n);
  }
}

export const describeCheck = (c: Check) => c.label ?? `${c.kind}:${JSON.stringify(c).slice(0, 80)}`;

import { DslEdge, DslNode, LOOP_BODY_BRANCH, NodeId, NodeType, WorkflowDsl, branchHandle, parseBranchHandle } from "./types.js";

export const isStart = (n: DslNode) => n.id === "start" || n.type === NodeType.START;
export const isMainEnd = (n: DslNode) => n.id === "end";
export const isBranchEnd = (n: DslNode) => n.type === NodeType.END && n.id !== "end";
export const isTrigger = (n: DslNode) => n.type === NodeType.TRIGGER;
export const isLoop = (n: DslNode) => n.type === NodeType.LOOP || n.data?.id === NodeId.LOOP;
export const isLoopEnd = (n: DslNode) => n.type === NodeType.LOOP_END || n.data?.id === NodeId.LOOP_END;
export const isMerge = (n: DslNode) =>
  !isLoopEnd(n) && (n.type === NodeType.MERGE || n.data?.id === NodeId.MERGE || n.data?.parameters?._meta?.nodeType === NodeType.MERGE);
export const isRouter = (n: DslNode) => !isLoop(n) && !isLoopEnd(n) && (n.type === NodeType.ROUTER || n.data?.id === NodeId.ROUTER);
export const isBlock = (n: DslNode) => isRouter(n) || isLoop(n);
export const isConvergence = (n: DslNode) => isMerge(n) || isLoopEnd(n);
export const ownerOf = (n: DslNode): string | undefined => n._ownerRouterId ?? n._ownerLoopId;

export type BlockType = "router" | "loop";
export interface Scope {
  blockId: string;
  branchId: string;
  blockType: BlockType;
}

export interface BranchNode {
  branchId: string;
  name: string;
  edgeId: string | null;
  seq: Seq;
}
export type Item = { kind: "node"; id: string } | { kind: "block"; id: string; blockType: BlockType; branches: BranchNode[]; convergenceId: string | null };
export interface Seq {
  items: Item[];
  terminal: "end" | "branchEnd" | "convergence" | "broken";
  terminalNodeId?: string;
}

export interface StructIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface NodeInfo {
  chain: Scope[];
  convergenceOf?: string;
}

export interface Parsed {
  root: Seq;
  entryId: string | null;
  info: Map<string, NodeInfo>;
  convergence: Map<string, string>;
  issues: StructIssue[];
}

export class Graph {
  readonly byId = new Map<string, DslNode>();
  readonly out = new Map<string, DslEdge[]>();
  readonly inc = new Map<string, DslEdge[]>();

  constructor(readonly dsl: WorkflowDsl) {
    for (const n of dsl.nodes) this.byId.set(n.id, n);
    for (const e of dsl.edges) {
      if (!this.out.has(e.source)) this.out.set(e.source, []);
      this.out.get(e.source)!.push(e);
      if (!this.inc.has(e.target)) this.inc.set(e.target, []);
      this.inc.get(e.target)!.push(e);
    }
  }
  node(id: string) {
    return this.byId.get(id);
  }
  outEdges(id: string) {
    return this.out.get(id) ?? [];
  }
  inEdges(id: string) {
    return this.inc.get(id) ?? [];
  }
}

export function declaredBranches(n: DslNode): { id: string; name: string; isDefault?: boolean }[] {
  if (isLoop(n)) return [{ id: LOOP_BODY_BRANCH.id, name: LOOP_BODY_BRANCH.name }];
  const b = n.executionInfo?.branches ?? n.data?.parameters?.branches;
  return Array.isArray(b) ? b : [];
}

export function parse(dsl: WorkflowDsl): Parsed {
  const g = new Graph(dsl);
  const issues: StructIssue[] = [];
  const info = new Map<string, NodeInfo>();
  const convergence = new Map<string, string>();
  const visited = new Set<string>();
  const usedEdges = new Set<string>();

  for (const e of dsl.edges) {
    if (!g.node(e.source) || !g.node(e.target)) issues.push({ code: "DANGLING_EDGE", message: `Edge ${e.id} references a missing node (${e.source} → ${e.target})`, edgeId: e.id });
  }

  const triggers = dsl.nodes.filter(isTrigger);
  const start = dsl.nodes.find(isStart);
  let entryId: string | null = null;
  if (triggers.length > 1) issues.push({ code: "MULTIPLE_TRIGGERS", message: `Found ${triggers.length} trigger nodes; exactly one is allowed` });
  if (triggers.length >= 1) {
    entryId = triggers[0].id;
    if (start) issues.push({ code: "START_WITH_TRIGGER", message: "The 'start' placeholder must be replaced by the trigger, but both exist", nodeId: start.id });
  } else if (start) {
    entryId = start.id;
  } else {
    issues.push({ code: "NO_ENTRY", message: "Workflow has neither a trigger nor a 'start' node" });
  }
  if (!dsl.nodes.some(isMainEnd)) issues.push({ code: "NO_END", message: "Workflow has no 'end' node" });

  const resolving = new Set<string>();
  const findConvergence = (block: DslNode): string | null => {
    if (resolving.has(block.id)) {
      issues.push({ code: "CYCLE", message: `Block ${block.id} is part of a cycle`, nodeId: block.id });
      return null;
    }
    resolving.add(block.id);
    try {
      return findConvergenceInner(block);
    } finally {
      resolving.delete(block.id);
    }
  };
  const findConvergenceInner = (block: DslNode): string | null => {
    const wantLoopEnd = isLoop(block);
    const owned = dsl.nodes.find((n) => ownerOf(n) === block.id && (wantLoopEnd ? isLoopEnd(n) : isMerge(n)));
    if (owned) return owned.id;
    // Legacy DSL (e.g. shipped templates) may lack the owner pointer: walk a branch, skipping nested blocks.
    for (const br of declaredBranches(block)) {
      const edge = g.outEdges(block.id).find((e) => e.sourceHandle === branchHandle(block.id, br.id));
      let cur = edge?.target;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const n = g.node(cur);
        if (!n) break;
        if (isConvergence(n)) return (wantLoopEnd ? isLoopEnd(n) : isMerge(n)) ? n.id : null;
        if (isBlock(n)) {
          const inner = findConvergence(n);
          if (!inner) break;
          cur = g.outEdges(inner)[0]?.target;
          continue;
        }
        if (n.type === NodeType.END) break;
        cur = g.outEdges(cur)[0]?.target;
      }
    }
    return null;
  };

  const markEdge = (e: DslEdge | undefined) => e && usedEdges.add(e.id);

  const walkSeq = (firstEdge: DslEdge | undefined, stopAt: string | null, chain: Scope[]): Seq => {
    const items: Item[] = [];
    let edge = firstEdge;
    while (true) {
      if (!edge) return { items, terminal: "broken" };
      markEdge(edge);
      const id = edge.target;
      const n = g.node(id);
      if (!n) return { items, terminal: "broken" };
      if (stopAt && id === stopAt) return { items, terminal: "convergence", terminalNodeId: id };
      if (visited.has(id)) {
        issues.push({ code: "REVISITED_NODE", message: `Node ${id} is reached by more than one path; a node may only have one incoming path outside a merge`, nodeId: id });
        return { items, terminal: "broken" };
      }
      if (isConvergence(n)) {
        issues.push({ code: "UNEXPECTED_CONVERGENCE", message: `${n.type} ${id} is reached from outside the block it closes`, nodeId: id });
        return { items, terminal: "broken" };
      }
      visited.add(id);
      info.set(id, { chain });
      if (isMainEnd(n)) {
        if (chain.length) issues.push({ code: "END_INSIDE_BLOCK", message: `Branch of ${chain[chain.length - 1].blockId} reaches the main 'end' without passing its merge`, nodeId: id });
        return { items, terminal: "end", terminalNodeId: id };
      }
      if (isBranchEnd(n)) {
        if (!chain.length) issues.push({ code: "BRANCH_END_OUTSIDE_BRANCH", message: `Branch end ${id} is not inside a router branch`, nodeId: id });
        return { items, terminal: "branchEnd", terminalNodeId: id };
      }
      if (isBlock(n)) {
        const blockType: BlockType = isLoop(n) ? "loop" : "router";
        const convId = findConvergence(n);
        if (!convId) issues.push({ code: blockType === "loop" ? "MISSING_LOOP_END" : "MISSING_MERGE", message: `${blockType} ${id} has no ${blockType === "loop" ? "loop_end" : "merge"} node`, nodeId: id });
        else convergence.set(id, convId);
        const outs = g.outEdges(id);
        const branches: BranchNode[] = [];
        const declared = declaredBranches(n);
        if (!declared.length) issues.push({ code: "ROUTER_WITHOUT_BRANCHES", message: `Router ${id} declares no branches`, nodeId: id });
        for (const br of declared) {
          const brEdges = outs.filter((e) => e.sourceHandle === branchHandle(id, br.id));
          if (brEdges.length !== 1) {
            issues.push({ code: "BRANCH_EDGE", message: `Branch '${br.id}' of ${id} must have exactly one outgoing edge with sourceHandle ${branchHandle(id, br.id)} (found ${brEdges.length})`, nodeId: id });
          }
          const seq = walkSeq(brEdges[0], convId, [...chain, { blockId: id, branchId: br.id, blockType }]);
          branches.push({ branchId: br.id, name: br.name, edgeId: brEdges[0]?.id ?? null, seq });
        }
        for (const e of outs) {
          const h = parseBranchHandle(e.sourceHandle);
          if (!h || h.blockId !== id || !declared.some((b) => b.id === h.branchId)) {
            issues.push({ code: "UNKNOWN_BRANCH_EDGE", message: `Edge ${e.id} leaves ${id} without a valid branch handle (${e.sourceHandle ?? "none"})`, edgeId: e.id });
          }
        }
        if (blockType === "router" && branches.length && branches.every((b) => b.seq.terminal !== "convergence")) {
          issues.push({ code: "LAST_CONTINUING_BRANCH", message: `No branch of router ${id} continues to its merge`, nodeId: id });
        }
        items.push({ kind: "block", id, blockType, branches, convergenceId: convId });
        if (!convId) return { items, terminal: "broken" };
        visited.add(convId);
        info.set(convId, { chain, convergenceOf: id });
        const convOut = g.outEdges(convId);
        if (convOut.length !== 1) {
          issues.push({ code: "CONVERGENCE_OUT", message: `${convId} must have exactly one outgoing edge (found ${convOut.length})`, nodeId: convId });
        }
        edge = convOut[0];
        continue;
      }
      items.push({ kind: "node", id });
      const outs = g.outEdges(id);
      if (outs.length !== 1) {
        issues.push({ code: outs.length ? "MULTIPLE_OUTGOING" : "DEAD_END", message: `Node ${id} must have exactly one outgoing edge (found ${outs.length})`, nodeId: id });
      }
      edge = outs[0];
    }
  };

  let root: Seq = { items: [], terminal: "broken" };
  if (entryId) {
    const entry = g.node(entryId)!;
    visited.add(entryId);
    info.set(entryId, { chain: [] });
    if (g.inEdges(entryId).length) issues.push({ code: "ENTRY_HAS_INCOMING", message: `Entry node ${entryId} must not have incoming edges`, nodeId: entryId });
    const outs = g.outEdges(entryId);
    if (outs.length !== 1) issues.push({ code: "ENTRY_OUT", message: `Entry node ${entryId} must have exactly one outgoing edge (found ${outs.length})`, nodeId: entryId });
    root = walkSeq(outs[0], null, []);
    root.items.unshift({ kind: "node", id: entry.id });
    if (root.terminal !== "end") issues.push({ code: "MAIN_PATH_BROKEN", message: "The main path does not reach 'end'" });
  }

  for (const n of dsl.nodes) {
    if (!visited.has(n.id)) issues.push({ code: "ORPHAN_NODE", message: `Node ${n.id} is not reachable from the entry node`, nodeId: n.id });
  }
  for (const e of dsl.edges) {
    if (!usedEdges.has(e.id) && g.node(e.source) && g.node(e.target) && visited.has(e.source)) {
      issues.push({ code: "EXTRA_EDGE", message: `Edge ${e.id} (${e.source} → ${e.target}) is not part of the workflow structure`, edgeId: e.id });
    }
  }
  const ids = new Set<string>();
  for (const n of dsl.nodes) {
    if (ids.has(n.id)) issues.push({ code: "DUPLICATE_NODE_ID", message: `Duplicate node id ${n.id}`, nodeId: n.id });
    ids.add(n.id);
  }
  const eids = new Set<string>();
  for (const e of dsl.edges) {
    if (eids.has(e.id)) issues.push({ code: "DUPLICATE_EDGE_ID", message: `Duplicate edge id ${e.id}`, edgeId: e.id });
    eids.add(e.id);
  }
  return { root, entryId, info, convergence, issues };
}

/** Ids of all nodes upstream of `id` (reverse reachability over edges). */
export function ancestors(g: Graph, id: string): Set<string> {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const e of g.inEdges(cur)) {
      if (!seen.has(e.source)) {
        seen.add(e.source);
        stack.push(e.source);
      }
    }
  }
  return seen;
}

export function nextId(dsl: WorkflowDsl, prefix: string, kind: "node" | "edge"): () => string {
  const pool = kind === "node" ? dsl.nodes.map((n) => n.id) : dsl.edges.map((e) => e.id);
  let max = 0;
  for (const id of pool) {
    if (id.startsWith(prefix)) {
      const n = Number(id.slice(prefix.length));
      if (Number.isInteger(n) && n > max) max = n;
    }
  }
  return () => `${prefix}${++max}`;
}

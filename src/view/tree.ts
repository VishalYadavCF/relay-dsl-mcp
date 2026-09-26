import { Graph, Seq, declaredBranches, isLoop, isTrigger, parse } from "../dsl/graph.js";
import { DslNode, NodeType, Workflow } from "../dsl/types.js";
import { ValidationResult } from "../validate/validate.js";

export function nodeKind(n: DslNode): string {
  if (isTrigger(n)) return `trigger [${n.data.id}]`;
  if (n.executionInfo?.plugin) return `${n.executionInfo.plugin.id}.${n.executionInfo.actionName}`;
  if (n.type === NodeType.DATA_FETCHER) return "data_fetcher (auto)";
  return n.data.id;
}

function status(n: DslNode, v: ValidationResult): string {
  const mine = [...v.errors, ...v.warnings].filter((i) => i.nodeId === n.id);
  if (!mine.length) return "✓";
  const missing = mine.filter((i) => i.code === "MISSING_CONFIG" || i.code === "MISSING_CONNECTION");
  const errs = v.errors.filter((i) => i.nodeId === n.id);
  const parts: string[] = [];
  if (missing.length) parts.push(`missing: ${missing.map((m) => (m.code === "MISSING_CONNECTION" ? "connectionId" : m.message.replace(/^.*missing: /, ""))).join(", ")}`);
  if (errs.length) parts.push(`error: ${errs.map((e) => e.code).join(", ")}`);
  return `✗ ${parts.join("; ") || mine.map((m) => m.code).join(", ")}`;
}

function condSummary(c: any): string {
  if (!c?.groups?.length) return "";
  return c.groups
    .map((g: any) => (g.conditions ?? []).map((x: any) => `${x.field} ${x.operator}${x.value !== undefined && x.value !== "" ? " " + JSON.stringify(x.value) : ""}`).join(g.logicalOperator === "OR" ? " OR " : " AND "))
    .join(" | ");
}

export function renderTree(wf: Workflow, v: ValidationResult): string {
  const dsl = wf.dsl;
  const g = new Graph(dsl);
  const p = parse(dsl);
  const lines: string[] = [`${wf.id} "${wf.displayName}"${wf.description ? ` — ${wf.description}` : ""}`];
  const line = (indent: string, arrow: string, n: DslNode) => {
    const name = n.data?.name ? ` "${n.data.name}"` : "";
    const cfg = isTrigger(n) || n.type === NodeType.START ? "" : ` ${status(n, v)}`;
    lines.push(`${indent}${arrow}${n.id} ${nodeKind(n)}${name}${cfg}`);
  };
  const walk = (seq: Seq, indent: string, first: boolean) => {
    seq.items.forEach((it, i) => {
      const n = g.node(it.id)!;
      const arrow = first && i === 0 ? "" : "→ ";
      if (it.kind === "node") return line(indent, arrow, n);
      if (isLoop(n)) {
        lines.push(`${indent}${arrow}${n.id} loop "${n.data.name}" over ${n.executionInfo?.items || "(no items)"} ${status(n, v)}`);
        const body = it.branches[0];
        lines.push(`${indent}    body${body.seq.items.length ? ":" : ": (empty)"}`);
        walk(body.seq, indent + "      ", false);
      } else {
        lines.push(`${indent}${arrow}${n.id} router "${n.data.name}" (${n.executionInfo?.executionType ?? "?"})`);
        const decl = declaredBranches(n);
        it.branches.forEach((b, bi) => {
          const d = decl.find((x) => x.id === b.branchId);
          const cond = condSummary(n.executionInfo?.conditions?.[b.branchId]);
          const tag = d?.isDefault ? " (default)" : cond ? ` [${cond}]` : " [no conditions]";
          const empty = !b.seq.items.length && b.seq.terminal === "convergence";
          lines.push(`${indent}    ${bi === it.branches.length - 1 ? "└" : "├"} ${b.branchId} "${b.name}"${tag}${empty ? ": (empty)" : ""}`);
          walk(b.seq, indent + "    │   ", false);
          if (b.seq.terminal === "branchEnd") lines.push(`${indent}    │   → ${b.seq.terminalNodeId} branch end (terminates)`);
        });
      }
      if (it.convergenceId) lines.push(`${indent}  ${it.convergenceId} ${isLoop(n) ? "loop_end" : "merge"}`);
    });
  };
  walk(p.root, "", true);
  if (p.root.terminal === "end") lines.push("→ end");
  if (p.issues.length) {
    lines.push("", "STRUCTURE PROBLEMS:");
    for (const i of p.issues) lines.push(`- ${i.code}: ${i.message}`);
    const listed = new Set(p.info.keys());
    const rest = dsl.nodes.filter((n) => !listed.has(n.id));
    if (rest.length) lines.push("Unplaced nodes: " + rest.map((n) => `${n.id} ${nodeKind(n)}`).join(", "));
  }
  const noTrigger = v.warnings.find((w) => w.code === "NO_TRIGGER");
  if (noTrigger) lines.push("", "(no trigger yet: call set_trigger)");
  return lines.join("\n");
}

/** Full, AI-oriented config of selected nodes (for get_workflow({ nodeIds })). */
export function nodeDetails(wf: Workflow, ids: string[]) {
  return ids.map((id) => {
    const n = wf.dsl.nodes.find((x) => x.id === id);
    if (!n) return { id, error: "UNKNOWN_NODE" };
    const ei = n.executionInfo ?? {};
    let config: unknown;
    if (ei.plugin) config = { ...(ei.config ?? {}), connectionId: ei.auth?.connectionId ?? null };
    else if (n.type === NodeType.TRIGGER) config = { conditions: n.data.parameters?.conditions ?? [], conditionLogic: n.data.parameters?.conditionLogic ?? [], cronExpression: n.data.parameters?.eventData?.cron_schedule?.cronExpression };
    else if (n.data.id === "code-node") config = { code: ei.config?.sourceCode?.code, arguments: ei.config?.arguments };
    else if (ei.config) config = ei.config;
    else config = ei;
    return {
      id,
      kind: nodeKind(n),
      name: n.data.name,
      ...(n.parentRouterId && { inBlock: { blockId: n.parentRouterId, branchId: n.parentBranchId } }),
      config,
      ...(n.type === NodeType.ROUTER && { branches: ei.branches, conditions: ei.conditions, executionType: ei.executionType }),
    };
  });
}

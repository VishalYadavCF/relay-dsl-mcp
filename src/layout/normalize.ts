import { DslNode, LOOP_BODY_BRANCH, WorkflowDsl } from "../dsl/types.js";
import { Parsed, Seq, StructIssue, isBranchEnd, isLoop, isLoopEnd, parse } from "../dsl/graph.js";
import { isApprovalRouterNode } from "../ops/builders.js";

export const LAYOUT = {
  START_Y: 100,
  CENTER_X: 375,
  NODE_WIDTH: 250,
  V: 200,
  BRANCH_HANDLE_OFFSET: 120,
  CONVERGENCE_OFFSET: 80,
  /** Canvas places loop-body steps right of the loop so the return rail can run on its left. */
  LOOP_BODY_OFFSET_X: 150,
} as const;

const STAMP_KEYS = ["parentRouterId", "parentBranchId", "parentBranchNodeType"] as const;

/**
 * Derive every structural field from the graph itself: parent stamps, convergence owner
 * pointers, branch-end merge pointers, positions and loop children. Operations only edit
 * nodes/edges; this pass makes the result match what the canvas would have produced.
 */
export function normalize(dsl: WorkflowDsl): { dsl: WorkflowDsl; issues: StructIssue[]; parsed: Parsed } {
  const parsed = parse(dsl);
  if (parsed.issues.length) return { dsl, issues: parsed.issues, parsed };
  const out: WorkflowDsl = { ...dsl, nodes: dsl.nodes.map((n) => structuredClone(n)), edges: dsl.edges.map(minimalEdge) };
  const byId = new Map(out.nodes.map((n) => [n.id, n]));

  for (const [id, info] of parsed.info) {
    const n = byId.get(id)!;
    const last = info.chain[info.chain.length - 1];
    if (info.convergenceOf) {
      if (isLoopEnd(n)) {
        n._ownerLoopId = info.convergenceOf;
        delete n._ownerRouterId;
      } else {
        n._ownerRouterId = info.convergenceOf;
        delete n._ownerLoopId;
      }
      // buildConvergenceNode stamps a merge only inside a loop body; buildApprovalSetup stamps the
      // approval merge with whatever branch encloses it (router or loop).
      const owner = byId.get(info.convergenceOf);
      if (last && (last.blockType === "loop" || (owner && isApprovalRouterNode(owner)))) setStamps(n, last.blockId, last.branchId, last.blockType);
      else clearStamps(n);
      continue;
    }
    if (last) setStamps(n, last.blockId, last.branchId, last.blockType);
    else clearStamps(n);
    if (isBranchEnd(n) && last) {
      const conv = parsed.convergence.get(last.blockId);
      if (conv) n._mergeNodeId = conv;
    }
  }

  // Canvas IconNode treats nodes[0] as the start node and omits its target handle
  // (IconNode/index.tsx: isStart = type === START || nodeIndex === 0), so the entry must be first.
  if (parsed.entryId) {
    const i = out.nodes.findIndex((n) => n.id === parsed.entryId);
    if (i > 0) out.nodes.unshift(...out.nodes.splice(i, 1));
  }

  layoutSeq(parsed.root, LAYOUT.CENTER_X, LAYOUT.START_Y, byId, true);

  for (const n of out.nodes) {
    if (!isLoop(n)) continue;
    const children = out.nodes
      .filter((c) => c.parentRouterId === n.id && c.parentBranchId === LOOP_BODY_BRANCH.id)
      .sort((a, b) => a.position.y - b.position.y)
      .map((c) => c.id);
    n.executionInfo = { ...(n.executionInfo ?? {}), children };
  }
  return { dsl: out, issues: [], parsed };
}

function minimalEdge(e: WorkflowDsl["edges"][number]) {
  const m: WorkflowDsl["edges"][number] = { id: e.id, source: e.source, target: e.target };
  if (e.sourceHandle) m.sourceHandle = e.sourceHandle;
  if (e.targetHandle) m.targetHandle = e.targetHandle;
  return m;
}

function setStamps(n: DslNode, blockId: string, branchId: string, type: "router" | "loop") {
  n.parentRouterId = blockId;
  n.parentBranchId = branchId;
  n.parentBranchNodeType = type;
}
function clearStamps(n: DslNode) {
  for (const k of STAMP_KEYS) delete n[k];
}

function seqWidth(seq: Seq): number {
  let w: number = LAYOUT.NODE_WIDTH;
  for (const it of seq.items) {
    if (it.kind === "block") w = Math.max(w, it.branches.reduce((s, b) => s + seqWidth(b.seq), 0));
  }
  return w;
}

function place(byId: Map<string, DslNode>, id: string | undefined, cx: number, y: number) {
  const n = id ? byId.get(id) : undefined;
  if (n) n.position = { x: cx - LAYOUT.NODE_WIDTH / 2, y };
}

function layoutSeq(seq: Seq, cx: number, y: number, byId: Map<string, DslNode>, isRoot = false): number {
  for (const it of seq.items) {
    place(byId, it.id, cx, y);
    if (it.kind === "node") {
      y += LAYOUT.V;
      continue;
    }
    const widths = it.branches.map((b) => seqWidth(b.seq));
    const total = widths.reduce((s, w) => s + w, 0);
    const isLoopBlock = it.blockType === "loop";
    let left = (isLoopBlock ? cx + LAYOUT.LOOP_BODY_OFFSET_X : cx) - total / 2;
    const branchY = y + LAYOUT.V + LAYOUT.BRANCH_HANDLE_OFFSET;
    let bottom = y + LAYOUT.V;
    it.branches.forEach((b, i) => {
      const bcx = left + widths[i] / 2;
      left += widths[i];
      let endY = layoutSeq(b.seq, bcx, branchY, byId);
      if (b.seq.terminal === "branchEnd") {
        place(byId, b.seq.terminalNodeId, bcx, endY);
        endY += LAYOUT.V;
      }
      if (b.seq.items.length || b.seq.terminal === "branchEnd") bottom = Math.max(bottom, endY);
    });
    const convY = bottom + (isLoopBlock ? 0 : LAYOUT.CONVERGENCE_OFFSET);
    place(byId, it.convergenceId ?? undefined, cx, convY);
    y = convY + LAYOUT.V;
  }
  if (isRoot && seq.terminal === "end") place(byId, seq.terminalNodeId, cx, y);
  return y;
}

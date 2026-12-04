import { RETIRED_NODE_TYPES, RUN_CODE_ID } from "../catalog/builtin.js";
import { Catalog } from "../catalog/catalog.js";
import { CatalogEntry } from "../catalog/types.js";
import {
  Graph,
  Parsed,
  Scope,
  declaredBranches,
  isBlock,
  isBranchEnd,
  isConvergence,
  isLoop,
  isLoopEnd,
  isMainEnd,
  isRouter,
  isStart,
  isTrigger,
  nextId,
  parse,
} from "../dsl/graph.js";
import { BRANCH_END_ID_PREFIX, DslEdge, DslNode, EDGE_ID_PREFIX, NODE_ID_PREFIX, NodeId, NodeType, WorkflowDsl, branchHandle, parseBranchHandle } from "../dsl/types.js";
import {
  APPROVAL_DECISION_PATH,
  approvalConditions,
  branchEndNode,
  builtinNode,
  conditionsSignature,
  convergenceNode,
  dataFetcherNode,
  isApprovalAction,
  loopNode,
  pieceNode,
  routerNode,
  toRouterConditions,
  triggerNode,
} from "./builders.js";
import { OpError } from "./errors.js";
import { Anchor, BranchInput, ParsedOperation } from "./schemas.js";
import { configureNode } from "./configure.js";

/** Ids an operation created: node ids (strings, usable as "$alias" / "$alias.key") and lists such as branch ids. */
export type Created = Record<string, string | string[]>;

interface Fragment {
  nodes: DslNode[];
  edges: DslEdge[];
  entry: string;
  exit: string;
}

/** Mutable editing session over a DSL copy. Every op re-parses so it always sees current structure. */
export class Editor {
  dsl: WorkflowDsl;
  constructor(
    dsl: WorkflowDsl,
    readonly catalog: Catalog,
  ) {
    this.dsl = structuredClone(dsl);
  }

  private graph() {
    return new Graph(this.dsl);
  }
  private parsed(): Parsed {
    const p = parse(this.dsl);
    const blocking = p.issues.filter((i) => !["MAIN_PATH_BROKEN"].includes(i.code));
    if (blocking.length) {
      throw new OpError("INVALID_STRUCTURE", `The stored workflow is structurally invalid: ${blocking.map((i) => i.message).join("; ")}`, "Fix or delete the offending nodes first (validate_workflow lists the problems).");
    }
    return p;
  }
  private newNodeId() {
    return nextId(this.dsl, NODE_ID_PREFIX, "node")();
  }
  /** Allocator for several ids at once (ids are derived from the current max, so allocate before pushing). */
  private nodeIds() {
    return nextId(this.dsl, NODE_ID_PREFIX, "node");
  }
  private newEdgeId() {
    return nextId(this.dsl, EDGE_ID_PREFIX, "edge")();
  }
  private node(id: string): DslNode {
    const n = this.dsl.nodes.find((x) => x.id === id);
    if (!n) throw new OpError("UNKNOWN_NODE", `Node '${id}' does not exist`, "Call get_workflow to see the current node ids.", id);
    return n;
  }
  private addEdge(source: string, target: string, sourceHandle?: string | null) {
    const e: DslEdge = { id: this.newEdgeId(), source, target };
    if (sourceHandle) e.sourceHandle = sourceHandle;
    this.dsl.edges.push(e);
    return e;
  }
  private removeEdges(pred: (e: DslEdge) => boolean) {
    this.dsl.edges = this.dsl.edges.filter((e) => !pred(e));
  }
  private removed: DslNode[] = [];
  private removeNodes(ids: Set<string>) {
    this.removed.push(...this.dsl.nodes.filter((n) => ids.has(n.id)));
    this.dsl.nodes = this.dsl.nodes.filter((n) => !ids.has(n.id));
    this.removeEdges((e) => ids.has(e.source) || ids.has(e.target));
  }

  private entryOrThrow(nodeType: string): CatalogEntry {
    const replacement = RETIRED_NODE_TYPES[nodeType];
    if (replacement) {
      // Not aliased: the canvas code node takes { code, arguments } with a sync `code(input)`, run_code takes
      // { code, inputs } with `async function code(inputs)`, so silently swapping types would build broken code.
      throw new OpError(
        "UNSUPPORTED_NODE_TYPE",
        `'${nodeType}' (the canvas code node) is not offered; code steps use '${replacement}'`,
        `Insert nodeType "${replacement}" with config { code: "export async function code(inputs) { return { ... }; }", inputs: { name: "\${node_1.output...}" } }. Call get_node_type({ ids: ["${replacement}"] }) for its contract.`,
      );
    }
    const e = this.catalog.resolve(nodeType);
    if (!e) throw new OpError("UNKNOWN_NODE_TYPE", `Unknown node type '${nodeType}'`, "Call list_node_types to find a valid id.");
    return e;
  }

  /** Scope chain an edge lives in (which block/branch a node inserted on it belongs to). */
  private chainOfEdge(p: Parsed, e: DslEdge): Scope[] {
    const src = this.node(e.source);
    const base = p.info.get(src.id)?.chain ?? [];
    const h = parseBranchHandle(e.sourceHandle);
    if (h && h.blockId === src.id && isBlock(src)) return [...base, { blockId: src.id, branchId: h.branchId, blockType: isLoop(src) ? "loop" : "router" }];
    return base;
  }

  private branchEdge(g: Graph, blockId: string, branchId: string): DslEdge {
    const e = g.outEdges(blockId).find((x) => x.sourceHandle === branchHandle(blockId, branchId));
    if (!e) {
      const known = declaredBranches(this.node(blockId)).map((b) => b.id);
      throw new OpError("UNKNOWN_BRANCH", `Block ${blockId} has no branch '${branchId}'`, `Known branches: ${known.join(", ")}`, blockId);
    }
    return e;
  }

  resolveAnchor(anchor: Anchor): DslEdge {
    const g = this.graph();
    const p = this.parsed();
    if (anchor.after !== undefined) {
      const n = this.node(anchor.after);
      if (isBlock(n)) {
        const conv = p.convergence.get(n.id);
        const brs = declaredBranches(n).map((b) => b.id);
        throw new OpError(
          "AMBIGUOUS_ANCHOR",
          `${n.id} is a ${isLoop(n) ? "loop" : "router"}; "after" it is ambiguous`,
          `Use { inBlock: { blockId: "${n.id}", branchId: one of [${brs.join(", ")}] }, at: "start" } to go inside, or { after: "${conv}" } to go after the whole block.`,
          n.id,
        );
      }
      if (isMainEnd(n) || isBranchEnd(n)) throw new OpError("AMBIGUOUS_ANCHOR", `Nothing can follow ${n.id}`, `Use { before: "${n.id}" }.`, n.id);
      const out = g.outEdges(n.id);
      if (out.length !== 1) throw new OpError("INVALID_STRUCTURE", `${n.id} has ${out.length} outgoing edges`, "Run validate_workflow.", n.id);
      return out[0];
    }
    if (anchor.before !== undefined) {
      const n = this.node(anchor.before);
      if (isTrigger(n) || isStart(n)) throw new OpError("AMBIGUOUS_ANCHOR", `Nothing can precede the entry node ${n.id}`, `Use { after: "${n.id}" }.`, n.id);
      if (isConvergence(n)) {
        const owner = p.info.get(n.id)?.convergenceOf;
        throw new OpError("AMBIGUOUS_ANCHOR", `${n.id} closes block ${owner}; "before" it is ambiguous`, `Use { inBlock: { blockId: "${owner}", branchId: "<branch>" }, at: "end" }.`, n.id);
      }
      const inc = g.inEdges(n.id);
      if (inc.length !== 1) throw new OpError("INVALID_STRUCTURE", `${n.id} has ${inc.length} incoming edges`, "Run validate_workflow.", n.id);
      return inc[0];
    }
    if (!anchor.inBlock) throw new OpError("INVALID_ARGS", "anchor needs exactly one of after | before | inBlock", "e.g. { after: \"node_2\" }");
    const block = this.node(anchor.inBlock.blockId);
    if (!isBlock(block)) throw new OpError("UNKNOWN_NODE", `${block.id} is not a router or loop`, "inBlock needs a router or loop id.", block.id);
    const branchId = anchor.inBlock.branchId ?? (isLoop(block) ? "body" : undefined);
    if (!branchId) {
      throw new OpError("AMBIGUOUS_ANCHOR", `Router ${block.id} needs a branchId`, `Branches: ${declaredBranches(block).map((b) => `${b.id} ("${b.name}")`).join(", ")}`, block.id);
    }
    const first = this.branchEdge(g, block.id, branchId);
    if (anchor.at === "start") return first;
    // Walk to the last edge of the branch: the one entering the convergence node or a branch end.
    const conv = p.convergence.get(block.id);
    let e = first;
    for (let guard = 0; guard < 10_000; guard++) {
      const t = this.node(e.target);
      if (t.id === conv || isBranchEnd(t)) return e;
      if (isBlock(t)) {
        const inner = p.convergence.get(t.id)!;
        e = g.outEdges(inner)[0];
      } else e = g.outEdges(t.id)[0];
      if (!e) break;
    }
    throw new OpError("INVALID_STRUCTURE", `Could not walk branch ${branchId} of ${block.id}`, "Run validate_workflow.", block.id);
  }

  private insertFragment(edge: DslEdge, f: Fragment) {
    this.removeEdges((e) => e.id === edge.id);
    this.dsl.nodes.push(...f.nodes);
    this.dsl.edges.push(...f.edges);
    this.addEdge(edge.source, f.entry, edge.sourceHandle);
    this.addEdge(f.exit, edge.target);
  }

  // ── operations ──────────────────────────────────────────────────────────────

  setTrigger(nodeType: string, config?: Record<string, unknown>): Created {
    const e = this.entryOrThrow(nodeType);
    if (e.kind !== "trigger") throw new OpError("WRONG_OPERATION", `'${nodeType}' is not a trigger`, "Use insert_node for steps; set_trigger only takes kind=trigger ids.");
    const created: Created = {};
    const start = this.dsl.nodes.find(isStart);
    const existing = this.dsl.nodes.find(isTrigger);
    let triggerId: string;
    if (existing) {
      const fresh = triggerNode(existing.id, e);
      Object.assign(existing, { data: fresh.data });
      triggerId = existing.id;
    } else if (start) {
      triggerId = this.newNodeId();
      const t = triggerNode(triggerId, e);
      // The canvas renders nodes[0] as the start (no target handle), so the trigger must lead.
      this.dsl.nodes.unshift(t);
      for (const edge of this.dsl.edges) if (edge.source === start.id) edge.source = triggerId;
      this.removeNodes(new Set([start.id]));
    } else throw new OpError("INVALID_STRUCTURE", "Workflow has neither a start node nor a trigger", "The workflow must be recreated.");
    created.trigger = triggerId;

    const g = this.graph();
    const out = g.outEdges(triggerId)[0];
    const next = out ? g.node(out.target) : undefined;
    const isScheduled = e.category === "cat_scheduled";
    if (isScheduled && next?.type !== NodeType.DATA_FETCHER && out) {
      const df = dataFetcherNode(this.newNodeId());
      this.insertFragment(out, { nodes: [df], edges: [], entry: df.id, exit: df.id });
      created.dataFetcher = df.id;
    } else if (!isScheduled && next?.type === NodeType.DATA_FETCHER) {
      const after = g.outEdges(next.id)[0];
      this.removeNodes(new Set([next.id]));
      if (after) this.addEdge(triggerId, after.target);
    }
    if (config && Object.keys(config).length) configureNode(this.node(triggerId), e, config);
    return created;
  }

  insertNode(nodeType: string, anchor: Anchor, name?: string, config?: Record<string, unknown>): Created {
    const e = this.entryOrThrow(nodeType);
    if (e.kind === "trigger") throw new OpError("WRONG_OPERATION", `'${nodeType}' is a trigger`, "Use set_trigger for triggers.");
    if (e.useOperation) throw new OpError("WRONG_OPERATION", `'${nodeType}' cannot be inserted with insert_node`, `Use ${e.useOperation}.`);
    const edge = this.resolveAnchor(anchor);
    const ids = this.nodeIds();
    const id = ids();
    const node = e.kind === "piece_action" ? pieceNode(id, e, name) : builtinNode(id, e.id, name);
    if (e.id === NodeId.WAIT && !name) node.data.name = `Wait ${this.dsl.nodes.filter((n) => n.data?.id === NodeId.WAIT).length + 1}`;
    if (config && Object.keys(config).length) configureNode(node, e, config);
    if (!isApprovalAction(e)) {
      this.insertFragment(edge, { nodes: [node], edges: [], entry: id, exit: id });
      return { node: id };
    }
    // Approval: node → Approval Router (Approved / Rejected) → merge, like buildApprovalSetup.
    const routerId = ids();
    const mergeId = ids();
    const { branches, conditions } = approvalConditions(id);
    const router = routerNode(routerId, branches, conditions, "EXECUTE_FIRST_MATCH", "Approval Router");
    const merge = convergenceNode(mergeId, routerId, false);
    this.insertFragment(edge, { nodes: [node, router, merge], edges: [], entry: id, exit: mergeId });
    this.addEdge(id, routerId);
    for (const b of branches) this.addEdge(routerId, mergeId, branchHandle(routerId, b.id));
    return { node: id, approvalRouter: routerId, merge: mergeId, approvalBranches: branches.map((b) => b.id) };
  }

  addRouter(anchor: Anchor, name?: string, branches?: BranchInput[], executionType?: string): Created {
    const edge = this.resolveAnchor(anchor);
    const input: BranchInput[] = branches?.length ? branches : [{ name: "Branch 1" }, { name: "Otherwise", isDefault: true }];
    // Upstream convention (DEFAULT_ROUTER_BRANCHES): the default branch is "default", others branch-1..n.
    let k = 0;
    let defaultTaken = false;
    const brs = input.map((b) => {
      const isDef = !!b.isDefault && !defaultTaken;
      if (isDef) defaultTaken = true;
      return { id: isDef ? "default" : `branch-${++k}`, name: b.name, ...(b.isDefault && { isDefault: true }) };
    });
    const conditions: Record<string, unknown> = {};
    input.forEach((b, i) => {
      if (b.conditions) conditions[brs[i].id] = toRouterConditions(b.conditions, brs[i].id);
    });
    this.assertDistinctConditions(conditions);
    brs.forEach((b, i) => this.assertUniqueName(brs.slice(0, i), b.name));
    const ids = this.nodeIds();
    const routerId = ids();
    const mergeId = ids();
    const router = routerNode(routerId, brs, conditions, executionType ?? "EXECUTE_FIRST_MATCH", name);
    const merge = convergenceNode(mergeId, routerId, false);
    this.insertFragment(edge, { nodes: [router, merge], edges: [], entry: routerId, exit: mergeId });
    for (const b of brs) this.addEdge(routerId, mergeId, branchHandle(routerId, b.id));
    return { router: routerId, merge: mergeId, branches: brs.map((b) => b.id) };
  }

  addLoop(anchor: Anchor, items: string, loopType?: string, name?: string): Created {
    const edge = this.resolveAnchor(anchor);
    const chain = this.chainOfEdge(this.parsed(), edge);
    const outer = chain.find((s) => s.blockType === "loop");
    if (outer) throw new OpError("NESTED_LOOP", `A loop cannot be placed inside loop ${outer.blockId}`, `Loops cannot be nested at any depth. Put the loop outside, or restructure the inner work (e.g. a ${RUN_CODE_ID} step that iterates).`, outer.blockId);
    const ids = this.nodeIds();
    const loopId = ids();
    const endId = ids();
    const loop = loopNode(loopId, items, loopType ?? "FOR_EACH", name);
    const end = convergenceNode(endId, loopId, true);
    this.insertFragment(edge, { nodes: [loop, end], edges: [], entry: loopId, exit: endId });
    this.addEdge(loopId, endId, branchHandle(loopId, "body"));
    return { loop: loopId, loopEnd: endId };
  }

  configureLoop(loopId: string, items?: string, loopType?: string): Created {
    const n = this.node(loopId);
    if (!isLoop(n)) throw new OpError("WRONG_OPERATION", `${loopId} is not a loop`, "Use configure_node for steps.", loopId);
    n.executionInfo = { ...(n.executionInfo ?? {}), ...(items !== undefined && { items }), ...(loopType && { loopType }) };
    return {};
  }

  private router(routerId: string) {
    const n = this.node(routerId);
    if (isLoop(n)) throw new OpError("WRONG_OPERATION", `${routerId} is a loop; loops have one fixed 'body' branch`, "Branch operations only apply to routers.", routerId);
    if (!isRouter(n)) throw new OpError("UNKNOWN_NODE", `${routerId} is not a router`, "Pass a router id.", routerId);
    n.executionInfo = n.executionInfo ?? { branches: [], conditions: {}, executionType: "EXECUTE_FIRST_MATCH" };
    n.executionInfo.conditions = n.executionInfo.conditions ?? {};
    return n;
  }

  private assertDistinctConditions(conds: Record<string, unknown>) {
    const seen = new Map<string, string>();
    for (const [b, c] of Object.entries(conds)) {
      const sig = conditionsSignature(c);
      if (!sig) continue;
      if (seen.has(sig)) throw new OpError("DUPLICATE_CONDITIONS", `Branches '${seen.get(sig)}' and '${b}' have identical conditions`, "Each branch needs distinct conditions.");
      seen.set(sig, b);
    }
  }

  addBranch(routerId: string, name: string, isDefault?: boolean, conditions?: BranchInput["conditions"]): Created {
    const r = this.router(routerId);
    const p = this.parsed();
    const merge = p.convergence.get(routerId)!;
    const brs: any[] = r.executionInfo!.branches;
    this.assertUniqueName(brs, name);
    if (isDefault && brs.some((b) => b.isDefault)) throw new OpError("INVALID_ARGS", `Router ${routerId} already has a default branch`, "Only one branch can be the default; add a conditional branch instead.", routerId);
    let i = brs.length + 1;
    while (brs.some((b) => b.id === `branch-${i}`)) i++;
    const id = isDefault ? "default" : `branch-${i}`;
    const entry = { id, name, ...(isDefault && { isDefault: true }) };
    // Upstream RouterConfiguration.addBranch inserts before a trailing default branch; order matters for EXECUTE_FIRST_MATCH.
    if (!isDefault && brs.at(-1)?.isDefault) brs.splice(brs.length - 1, 0, entry);
    else brs.push(entry);
    if (conditions) r.executionInfo!.conditions[id] = toRouterConditions(conditions, id);
    this.assertDistinctConditions(r.executionInfo!.conditions);
    this.addEdge(routerId, merge, branchHandle(routerId, id));
    return { branch: id, branches: brs.map((b) => b.id) };
  }

  /** Every node inside a given branch, at any depth (including nested blocks' merges). */
  private branchMembers(p: Parsed, blockId: string, branchId: string): Set<string> {
    const ids = new Set<string>();
    for (const [id, info] of p.info) if (info.chain.some((s) => s.blockId === blockId && s.branchId === branchId)) ids.add(id);
    return ids;
  }

  private assertUniqueName(brs: any[], name: string, exceptId?: string) {
    if (brs.some((b) => b.id !== exceptId && String(b.name).trim().toLowerCase() === name.trim().toLowerCase())) {
      throw new OpError("INVALID_ARGS", `A branch named '${name}' already exists`, "Branch names must be unique.");
    }
  }

  private continuingBranches(p: Parsed, routerId: string, except: string) {
    const block = findBlock(p, routerId);
    return block ? block.branches.filter((b) => b.branchId !== except && b.seq.terminal === "convergence").length : 0;
  }

  removeBranch(routerId: string, branchId: string): Created {
    const r = this.router(routerId);
    const g = this.graph();
    const p = this.parsed();
    this.branchEdge(g, routerId, branchId);
    if (r.executionInfo!.branches.length <= 2) {
      throw new OpError("INVALID_ARGS", `Router ${routerId} must keep at least two branches`, "Delete the whole router instead (delete_node), or add a branch first.", routerId);
    }
    if (!this.continuingBranches(p, routerId, branchId)) {
      throw new OpError("LAST_CONTINUING_BRANCH", `Removing '${branchId}' would leave no branch of ${routerId} reaching its merge`, "End a different branch or delete the whole router.", routerId);
    }
    const members = this.branchMembers(p, routerId, branchId);
    this.removeNodes(members);
    this.removeEdges((e) => e.source === routerId && e.sourceHandle === branchHandle(routerId, branchId));
    r.executionInfo!.branches = r.executionInfo!.branches.filter((b: any) => b.id !== branchId);
    delete r.executionInfo!.conditions[branchId];
    this.cleanupReferences(members);
    return {};
  }

  renameBranch(routerId: string, branchId: string, name: string): Created {
    const r = this.router(routerId);
    const b = r.executionInfo!.branches.find((x: any) => x.id === branchId);
    if (!b) throw new OpError("UNKNOWN_BRANCH", `Router ${routerId} has no branch '${branchId}'`, `Known: ${r.executionInfo!.branches.map((x: any) => x.id).join(", ")}`, routerId);
    this.assertUniqueName(r.executionInfo!.branches, name, branchId);
    b.name = name;
    return {};
  }

  setBranchConditions(routerId: string, branchId: string, conditions: NonNullable<BranchInput["conditions"]>): Created {
    const r = this.router(routerId);
    if (!r.executionInfo!.branches.some((x: any) => x.id === branchId)) {
      throw new OpError("UNKNOWN_BRANCH", `Router ${routerId} has no branch '${branchId}'`, `Known: ${r.executionInfo!.branches.map((x: any) => x.id).join(", ")}`, routerId);
    }
    r.executionInfo!.conditions[branchId] = toRouterConditions(conditions, branchId);
    this.assertDistinctConditions(r.executionInfo!.conditions);
    return {};
  }

  configureRouter(routerId: string, executionType: string): Created {
    this.router(routerId).executionInfo!.executionType = executionType;
    return {};
  }

  endBranch(routerId: string, branchId: string, discardNodes?: boolean): Created {
    const n = this.node(routerId);
    if (isLoop(n)) throw new OpError("END_BRANCH_IN_LOOP", `${routerId} is a loop; a loop body cannot be terminated`, "end_branch only applies to router branches.", routerId);
    this.router(routerId);
    const g = this.graph();
    const p = this.parsed();
    const first = this.branchEdge(g, routerId, branchId);
    if (isBranchEnd(this.node(first.target))) return { branchEnd: first.target };
    if (!this.continuingBranches(p, routerId, branchId)) {
      throw new OpError("LAST_CONTINUING_BRANCH", `Ending '${branchId}' would leave no branch of ${routerId} reaching its merge`, "At least one branch must continue to the merge.", routerId);
    }
    const merge = p.convergence.get(routerId)!;
    const members = this.branchMembers(p, routerId, branchId);
    if (members.size && !discardNodes) {
      throw new OpError("BRANCH_NOT_EMPTY", `Branch '${branchId}' of ${routerId} contains ${members.size} node(s): ${[...members].join(", ")}`, "Pass discardNodes: true to delete them together with the branch contents, or delete_node the steps first.", routerId);
    }
    this.removeNodes(members);
    this.removeEdges((e) => e.id === first.id);
    const endId = nextId(this.dsl, BRANCH_END_ID_PREFIX, "node")();
    this.dsl.nodes.push(branchEndNode(endId, merge));
    this.addEdge(routerId, endId, branchHandle(routerId, branchId));
    this.cleanupReferences(members);
    return { branchEnd: endId };
  }

  configure(nodeId: string, config: Record<string, unknown>, name?: string): Created {
    const n = this.node(nodeId);
    if (isRouter(n)) throw new OpError("WRONG_OPERATION", `${nodeId} is a router`, "Use set_branch_conditions / configure_router / add_branch.", nodeId);
    if (isLoop(n)) throw new OpError("WRONG_OPERATION", `${nodeId} is a loop`, "Use configure_loop.", nodeId);
    if (isStart(n) || isMainEnd(n) || isConvergence(n) || isBranchEnd(n)) throw new OpError("PROTECTED_NODE", `${nodeId} has no configuration`, "Configure a step node instead.", nodeId);
    const entry = this.entryFor(n);
    configureNode(n, entry, config);
    if (name) n.data.name = name;
    return {};
  }

  /** Catalog entry backing an existing node (piece action, built-in or trigger). */
  entryFor(n: DslNode): CatalogEntry | undefined {
    if (isTrigger(n)) return this.catalog.resolve(n.data.id);
    if (n.executionInfo?.plugin) return this.catalog.resolve(`${n.executionInfo.plugin.id}.${n.executionInfo.actionName}`);
    return this.catalog.resolve(n.data.id);
  }

  deleteNode(nodeId: string): Created {
    const n = this.node(nodeId);
    if (isStart(n) || isMainEnd(n)) throw new OpError("PROTECTED_NODE", `${nodeId} cannot be deleted`, "start/end are fixed.", nodeId);
    if (isTrigger(n)) throw new OpError("PROTECTED_NODE", "The trigger cannot be deleted", "Use set_trigger to change it.", nodeId);
    const g = this.graph();
    const p = this.parsed();
    if (isConvergence(n)) {
      const owner = p.info.get(n.id)?.convergenceOf;
      throw new OpError("PROTECTED_NODE", `${nodeId} closes block ${owner}`, `Delete the ${isLoopEnd(n) ? "loop" : "router"} ${owner} to remove the whole block.`, nodeId);
    }
    if (isBranchEnd(n)) {
      const inc = g.inEdges(n.id)[0];
      const scope = p.info.get(n.id)!.chain.at(-1)!;
      const merge = p.convergence.get(scope.blockId)!;
      this.removeNodes(new Set([n.id]));
      this.addEdge(inc.source, merge, inc.sourceHandle);
      return {};
    }
    const { exit: blockExit, members: removed } = this.extent(p, g, n);
    const inc = g.inEdges(n.id)[0];
    const out = g.outEdges(blockExit)[0];
    this.removeNodes(removed);
    if (inc && out) this.addEdge(inc.source, out.target, inc.sourceHandle);
    this.cleanupReferences(removed);
    return {};
  }

  /** The Approval Router an approval step leads into (a router whose conditions read the step's decision). */
  private approvalRouterAfter(g: Graph, n: DslNode): DslNode | undefined {
    const next = g.node(g.outEdges(n.id)[0]?.target ?? "");
    return next && isRouter(next) && JSON.stringify(next.executionInfo?.conditions ?? {}).includes(`\${${n.id}.${APPROVAL_DECISION_PATH}}`) ? next : undefined;
  }

  /**
   * What travels with a node when it is deleted or moved, from `n` through `exit`: a plain step is just itself;
   * a router or loop is its whole block (bodies at any depth and its merge/loop_end); an approval step brings
   * its Approval Router block (the approval cascade).
   */
  private extent(p: Parsed, g: Graph, n: DslNode): { exit: string; members: Set<string> } {
    const members = new Set<string>([n.id]);
    const collectBlock = (b: DslNode) => {
      members.add(b.id);
      for (const [id, info] of p.info) if (info.chain.some((s) => s.blockId === b.id)) members.add(id);
      const conv = p.convergence.get(b.id)!;
      members.add(conv);
      return conv;
    };
    if (isBlock(n)) return { exit: collectBlock(n), members };
    const approval = this.approvalRouterAfter(g, n);
    return { exit: approval ? collectBlock(approval) : n.id, members };
  }

  /**
   * Move an existing step to a new anchor (same anchor forms as insert_node), keeping its id, name, config and
   * connection. Plain steps move alone; a router or loop moves with its whole block; an approval step moves
   * with its Approval Router. Positions, parent stamps and loop children are not set here: applyOperations runs
   * normalize() after the batch, which re-derives all of them from the new edges. References are not rewritten:
   * one that now points at a later step fails the batch's final validation (BAD_REFERENCE).
   */
  moveNode(nodeId: string, anchor: Anchor): Created {
    const n = this.node(nodeId);
    const g = this.graph();
    const p = this.parsed();
    const refuse = (why: string, hint: string): never => {
      throw new OpError("UNMOVABLE_NODE", `${nodeId} cannot be moved: ${why}`, hint, nodeId);
    };
    if (isTrigger(n) || isStart(n)) refuse("the entry node is always first", "Use set_trigger to change the trigger; move the steps after it instead.");
    if (isMainEnd(n)) refuse("'end' is fixed", "Move the steps before it instead.");
    if (n.type === NodeType.DATA_FETCHER) refuse("a schedule trigger's Data Fetcher stays directly after the trigger", "Move the steps after it instead.");
    if (isBranchEnd(n)) refuse("a branch end terminates its branch", "delete_node it to let the branch reach the merge again, or end_branch the other branch.");
    if (isConvergence(n)) {
      const owner = p.info.get(n.id)?.convergenceOf;
      refuse(`it closes block ${owner}`, `Move the ${isLoopEnd(n) ? "loop" : "router"} ${owner}; its whole block moves with it.`);
    }
    const prev = g.node(g.inEdges(n.id)[0]?.source ?? "");
    if (prev && this.approvalRouterAfter(g, prev)?.id === n.id) refuse(`it is the Approval Router of approval step ${prev.id}`, `Move the approval step ${prev.id}; its Approval Router moves with it.`);

    const { exit, members } = this.extent(p, g, n);
    const inside = [anchor.after, anchor.before, anchor.inBlock?.blockId].find((id) => id !== undefined && members.has(id));
    if (inside !== undefined) {
      throw new OpError(
        "MOVE_INTO_ITSELF",
        inside !== nodeId
          ? `${inside} is part of what is being moved (${nodeId}${exit !== nodeId ? ` through ${exit}` : ""})`
          : anchor.inBlock?.blockId === nodeId
            ? `${nodeId} cannot be moved into its own ${isLoop(n) ? "body" : "branch"}`
            : `${nodeId} cannot be anchored to itself`,
        "Anchor to a node outside the moved step or block, e.g. { after: <a step before it> } or { before: <a step after it> }.",
        nodeId,
      );
    }
    const inc = g.inEdges(n.id);
    const out = g.outEdges(exit);
    const inner = this.dsl.edges.filter((e) => members.has(e.source) && members.has(e.target));
    const boundary = this.dsl.edges.filter((e) => members.has(e.source) !== members.has(e.target));
    if (inc.length !== 1 || out.length !== 1 || boundary.length !== 2) throw new OpError("INVALID_STRUCTURE", `${nodeId} is not connected as a single step or block`, "Run validate_workflow.", nodeId);

    // Detach: lift the fragment out and close the gap, then resolve the anchor on what remains. The new edge's id
    // is allocated while the fragment's edges are still present, so it can never collide with one of them.
    const gapId = this.newEdgeId();
    const nodes = this.dsl.nodes.filter((x) => members.has(x.id));
    this.dsl.nodes = this.dsl.nodes.filter((x) => !members.has(x.id));
    this.removeEdges((e) => members.has(e.source) || members.has(e.target));
    this.dsl.edges.push({ id: gapId, source: inc[0].source, target: out[0].target, ...(inc[0].sourceHandle && { sourceHandle: inc[0].sourceHandle }) });
    const edge = this.resolveAnchor(anchor);
    const loop = nodes.find(isLoop);
    if (loop) {
      const outer = this.chainOfEdge(this.parsed(), edge).find((s) => s.blockType === "loop");
      if (outer) throw new OpError("NESTED_LOOP", `Moving ${nodeId} there would put loop ${loop.id} inside loop ${outer.blockId}`, "Loops cannot be nested at any depth. Pick an anchor outside every loop body.", nodeId);
    }
    this.dsl.nodes.push(...nodes);
    this.dsl.edges.push(...inner);
    this.insertFragment(edge, { nodes: [], edges: [], entry: n.id, exit });
    return { node: nodeId };
  }

  setMetadata(name?: string, description?: string): Created {
    this.dsl.metadata = { ...(this.dsl.metadata ?? {}), ...(name !== undefined && { displayName: name }), ...(description !== undefined && { description }) };
    return {};
  }

  /** Blank ${deleted.x} references and prune router conditions left empty (as cleanupDeletedNodeReferences). */
  private cleanupReferences(deleted: Set<string>) {
    const varsOf = (nodes: DslNode[]) => new Set(nodes.filter((n) => n.data?.id === NodeId.SET_VARIABLE).flatMap((n) => Object.keys(n.executionInfo?.config?.variables ?? {})));
    const stillDefined = varsOf(this.dsl.nodes);
    const orphanVars = new Set([...varsOf(this.removed.filter((n) => deleted.has(n.id)))].filter((v) => !stillDefined.has(v)));
    const clean = (v: any): any => {
      if (typeof v === "string")
        return v
          .replace(/\$\{workflow\.variables\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => (orphanVars.has(name) ? "" : m))
          .replace(/\$\{([^.}]+)\.([^}]+)\}/g, (m, root) => (deleted.has(root) ? "" : m));
      if (Array.isArray(v)) return v.map(clean);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
      return v;
    };
    for (const node of this.dsl.nodes) {
      if (node.data?.parameters) node.data.parameters = clean(node.data.parameters);
      if (node.executionInfo) {
        const { children, branches, ...rest } = node.executionInfo;
        const ei: Record<string, any> = { ...clean(rest), ...(children && { children }), ...(branches && { branches }) };
        if (isRouter(node) && ei.conditions) {
          for (const [b, c] of Object.entries<any>(ei.conditions)) {
            c.groups = (c.groups ?? []).map((gr: any) => ({ ...gr, conditions: (gr.conditions ?? []).filter((x: any) => x.field) })).filter((gr: any) => gr.conditions.length);
            if (!c.groups.length) delete ei.conditions[b];
          }
        }
        node.executionInfo = ei;
      }
    }
  }

  apply(op: ParsedOperation): Created {
    switch (op.op) {
      case "set_trigger":
        return this.setTrigger(op.nodeType, op.config);
      case "insert_node":
        return this.insertNode(op.nodeType, op.anchor, op.name, op.config);
      case "add_router":
        return this.addRouter(op.anchor, op.name, op.branches, op.executionType);
      case "add_loop":
        return this.addLoop(op.anchor, op.items, op.loopType, op.name);
      case "configure_loop":
        return this.configureLoop(op.loopId, op.items, op.loopType);
      case "add_branch":
        return this.addBranch(op.routerId, op.name, op.isDefault, op.conditions);
      case "remove_branch":
        return this.removeBranch(op.routerId, op.branchId);
      case "rename_branch":
        return this.renameBranch(op.routerId, op.branchId, op.name);
      case "set_branch_conditions":
        return this.setBranchConditions(op.routerId, op.branchId, op.conditions);
      case "configure_router":
        return this.configureRouter(op.routerId, op.executionType);
      case "end_branch":
        return this.endBranch(op.routerId, op.branchId, op.discardNodes);
      case "configure_node":
        return this.configure(op.nodeId, op.config, op.name);
      case "delete_node":
        return this.deleteNode(op.nodeId);
      case "move_node":
        return this.moveNode(op.nodeId, op.anchor);
      case "set_workflow_metadata":
        return this.setMetadata(op.name, op.description);
    }
  }
}

function findBlock(p: Parsed, id: string) {
  const walk = (items: Parsed["root"]["items"]): any => {
    for (const it of items) {
      if (it.kind !== "block") continue;
      if (it.id === id) return it;
      for (const b of it.branches) {
        const f = walk(b.seq.items);
        if (f) return f;
      }
    }
    return undefined;
  };
  return walk(p.root.items) as Extract<Parsed["root"]["items"][number], { kind: "block" }> | undefined;
}

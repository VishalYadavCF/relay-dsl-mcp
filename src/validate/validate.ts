import { RUN_CODE_ID } from "../catalog/builtin.js";
import { Catalog, checkConfig } from "../catalog/catalog.js";
import { Graph, ancestors, isBranchEnd, isConvergence, isLoop, isRouter, isStart, isTrigger, parse } from "../dsl/graph.js";
import { DslNode, LOOP_BODY_BRANCH, NodeId, NodeType, WorkflowDsl } from "../dsl/types.js";
import { normalize } from "../layout/normalize.js";
import { conditionsSignature } from "../ops/builders.js";
import { PROMPT_VAR_RE, SET_VAR_RE, blockedCodePattern, waitIssue } from "../ops/configure.js";

export interface Issue {
  code: string;
  message: string;
  nodeId?: string;
  hint?: string;
}
export interface ValidationResult {
  errors: Issue[];
  warnings: Issue[];
}

const REF_RE = /\$\{([^}]+)\}/g;

// NodeTypeGroup at commonwebapp origin/master@77c234aa2 (common/src/types/enums.ts).
const KNOWN_TYPES = new Set(["trigger", "action.node", "router", "loop", "loop_end", "branch", "merge", "start", "end", "cf_default", "data_fetcher.node", "action.wait", "prompt", "js_code", "set_variable"]);
const BUILTIN_TYPE: Record<string, string> = {
  [NodeId.CODE]: NodeType.CODE,
  [NodeId.PROMPT]: NodeType.PROMPT,
  [NodeId.SET_VARIABLE]: NodeType.SET_VARIABLE,
  [NodeId.WAIT]: NodeType.WAIT,
  [NodeId.DATA_FETCHER]: NodeType.DATA_FETCHER,
  [NodeId.ROUTER]: NodeType.ROUTER,
  [NodeId.LOOP]: NodeType.LOOP,
  [NodeId.LOOP_END]: NodeType.LOOP_END,
  [NodeId.MERGE]: NodeType.MERGE,
};

function* strings(v: unknown, skip = new Set<string>()): Generator<string> {
  if (typeof v === "string") yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x, skip);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!skip.has(k)) yield* strings(x, skip);
}

function refPayload(n: DslNode): unknown[] {
  const params = { ...(n.data?.parameters ?? {}) };
  delete params._meta;
  delete params.eventData;
  delete params.event;
  delete params.triggerGroup;
  const { children, branches, ...ei } = n.executionInfo ?? {};
  if (ei.config?.sourceCode) ei.config = { ...ei.config, sourceCode: undefined };
  delete params.sourceCode;
  return [params, ei];
}

export function validate(dsl: WorkflowDsl, catalog: Catalog = Catalog.default()): ValidationResult {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  if (!dsl || !Array.isArray(dsl.nodes) || !Array.isArray(dsl.edges)) {
    return { errors: [{ code: "INVALID_DSL", message: "workflowUiDsl must have nodes[] and edges[]" }], warnings };
  }
  for (const n of dsl.nodes) {
    if (!n || typeof n.id !== "string" || typeof n.type !== "string" || !n.data || typeof n.data.id !== "string") {
      errors.push({ code: "INVALID_NODE", message: `Node ${n?.id ?? "?"} must have string id, type and data.id` , nodeId: n?.id });
    } else if (!n.position || typeof n.position.x !== "number" || typeof n.position.y !== "number") {
      errors.push({ code: "INVALID_NODE", message: `Node ${n.id} needs numeric position {x,y}`, nodeId: n.id });
    }
  }
  if (errors.length) return { errors, warnings };
  for (const n of dsl.nodes) {
    if (!KNOWN_TYPES.has(n.type)) errors.push({ code: "UNKNOWN_NODE_TYPE", message: `Node ${n.id} has type '${n.type}', which the canvas cannot render`, nodeId: n.id });
    else if (BUILTIN_TYPE[n.data.id] && BUILTIN_TYPE[n.data.id] !== n.type) errors.push({ code: "NODE_TYPE_MISMATCH", message: `Node ${n.id} is a '${n.data.id}' but has type '${n.type}' (expected '${BUILTIN_TYPE[n.data.id]}')`, nodeId: n.id });
  }

  const parsed = parse(dsl);
  for (const i of parsed.issues) errors.push({ code: i.code, message: i.message, nodeId: i.nodeId });
  if (parsed.entryId && dsl.nodes[0]?.id !== parsed.entryId) {
    errors.push({
      code: "ENTRY_NOT_FIRST",
      message: `nodes[0] is '${dsl.nodes[0]?.id}', but the entry node '${parsed.entryId}' must be first: the canvas renders nodes[0] as the start node without an input handle, so edges into it (e.g. into 'end') disappear`,
      nodeId: dsl.nodes[0]?.id,
      hint: "Put the trigger (or 'start') first in the nodes array.",
    });
  }
  if (!dsl.nodes.some(isTrigger)) warnings.push({ code: "NO_TRIGGER", message: "No trigger yet — the 'start' placeholder is still in place", hint: "Call set_trigger." });
  const g = new Graph(dsl);

  // Derived-structure consistency (only meaningful when the graph parses).
  if (!parsed.issues.length) {
    const norm = normalize(dsl).dsl;
    const derived = new Map(norm.nodes.map((n) => [n.id, n]));
    for (const n of dsl.nodes) {
      const d = derived.get(n.id)!;
      for (const k of ["parentRouterId", "parentBranchId", "parentBranchNodeType"] as const) {
        if ((n[k] ?? undefined) !== (d[k] ?? undefined)) {
          errors.push({ code: "PARENT_STAMP_MISMATCH", message: `${n.id}.${k} is ${JSON.stringify(n[k])} but the graph implies ${JSON.stringify(d[k])}`, nodeId: n.id });
          break;
        }
      }
      if (isConvergence(n) && (n._ownerRouterId ?? n._ownerLoopId) !== (d._ownerRouterId ?? d._ownerLoopId)) {
        warnings.push({ code: "OWNER_POINTER", message: `${n.id} should point to its block via ${isLoop(g.node(d._ownerLoopId ?? "") ?? ({} as any)) ? "_ownerLoopId" : "_ownerRouterId"} = ${d._ownerRouterId ?? d._ownerLoopId}`, nodeId: n.id });
      }
      if (isBranchEnd(n) && n._mergeNodeId !== d._mergeNodeId) warnings.push({ code: "BRANCH_END_POINTER", message: `${n.id}._mergeNodeId should be ${d._mergeNodeId}`, nodeId: n.id });
      if (isLoop(n)) {
        const expected = dsl.nodes
          .filter((c) => c.parentRouterId === n.id && c.parentBranchId === LOOP_BODY_BRANCH.id)
          .sort((a, b) => a.position.y - b.position.y)
          .map((c) => c.id);
        const actual: string[] = n.executionInfo?.children ?? [];
        if (JSON.stringify(expected) !== JSON.stringify(actual)) errors.push({ code: "LOOP_CHILDREN", message: `${n.id}.executionInfo.children is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`, nodeId: n.id });
      }
    }
  }

  // Nesting rules.
  for (const [id, info] of parsed.info) {
    const n = g.node(id)!;
    if (isLoop(n) && info.chain.some((s) => s.blockType === "loop")) errors.push({ code: "NESTED_LOOP", message: `Loop ${id} is inside another loop`, nodeId: id, hint: "Loops cannot be nested at any depth." });
    if (isBranchEnd(n) && info.chain.at(-1)?.blockType === "loop") errors.push({ code: "END_BRANCH_IN_LOOP", message: `Branch end ${id} is directly inside a loop body`, nodeId: id });
  }

  // Per-kind shape + completeness + references.
  const setVarsBy = new Map<string, Set<string>>();
  for (const n of dsl.nodes) {
    if (n.data?.id === NodeId.SET_VARIABLE) setVarsBy.set(n.id, new Set(Object.keys(n.executionInfo?.config?.variables ?? {})));
  }
  const triggerId = dsl.nodes.find(isTrigger)?.id;
  for (const n of dsl.nodes) {
    shapeChecks(n, catalog, errors, warnings);
    const info = parsed.info.get(n.id);
    const ups = ancestors(g, n.id);
    const enclosingLoops = new Set((info?.chain ?? []).filter((s) => s.blockType === "loop").map((s) => s.blockId));
    const runCode = `${n.executionInfo?.plugin?.id}.${n.executionInfo?.actionName}` === RUN_CODE_ID ? String(n.executionInfo?.config?.code ?? "") : undefined;
    for (const s of strings(refPayload(n))) {
      for (const m of s.matchAll(REF_RE)) {
        const expr = m[1].trim();
        const root = expr.split(".")[0];
        const upstream = `Valid upstream nodes: ${[...ups].filter((u) => !isStart(g.node(u)!)).join(", ") || "(none)"}`;
        // The workflow resolves every ${...} in a piece's inputs, run_code's code included, before the code runs.
        const hint = runCode?.includes(m[0])
          ? `In code.run_code code every \${...} is read as a workflow reference: use string concatenation ("Hi " + inputs.name) instead of template-literal interpolation, and pass workflow data through inputs. ${upstream}`
          : upstream;
        const bad = (why: string) => errors.push({ code: "BAD_REFERENCE", message: `${n.id} references \${${expr}}: ${why}`, nodeId: n.id, hint });
        if (root === "tenant") continue;
        if (root === "workflow") {
          const [, scope, name] = expr.split(".");
          if (scope !== "variables" || !name) bad("use ${workflow.variables.<name>}");
          else if (![...setVarsBy].some(([id, vars]) => ups.has(id) && vars.has(name))) bad(`no upstream set-variable node defines '${name}'`);
          continue;
        }
        if (root === "trigger") {
          if (!triggerId) bad("there is no trigger");
          continue;
        }
        const target = g.node(root);
        if (!target) {
          bad(`node '${root}' does not exist`);
          continue;
        }
        if (isLoop(target) && /^output\.(item|index)\b/.test(expr.slice(root.length + 1))) {
          if (!enclosingLoops.has(root)) bad(`loop item/index is only available inside loop ${root}'s body`);
          continue;
        }
        if (!ups.has(root)) bad(`node '${root}' is not upstream of ${n.id}`);
      }
    }
  }
  return { errors, warnings };
}

function shapeChecks(n: DslNode, catalog: Catalog, errors: Issue[], warnings: Issue[]) {
  const ei = n.executionInfo;
  const w = (code: string, message: string, hint?: string) => warnings.push({ code, message, nodeId: n.id, ...(hint && { hint }) });
  const e = (code: string, message: string) => errors.push({ code, message, nodeId: n.id });
  if (isRouter(n)) {
    if (!ei || !Array.isArray(ei.branches) || !ei.conditions || typeof ei.conditions !== "object" || Array.isArray(ei.conditions) || !ei.executionType) {
      e("EXECUTION_INFO_SHAPE", `Router ${n.id} needs executionInfo { branches[], conditions{}, executionType }`);
      return;
    }
    const ids = new Set(ei.branches.map((b: any) => b?.id));
    if (ei.branches.some((b: any) => !b || typeof b.id !== "string" || typeof b.name !== "string")) e("EXECUTION_INFO_SHAPE", `Router ${n.id} branches must be { id, name }`);
    for (const [k, c] of Object.entries<any>(ei.conditions)) {
      if (!ids.has(k)) e("EXECUTION_INFO_SHAPE", `Router ${n.id} has conditions for unknown branch '${k}'`);
      const okShape =
        c && typeof c === "object" && Array.isArray(c.groups) && c.groups.every((g: any) => g && Array.isArray(g.conditions) && g.conditions.every((r: any) => r && typeof r.field === "string" && typeof r.operator === "string"));
      if (!okShape) e("EXECUTION_INFO_SHAPE", `Router ${n.id} conditions for '${k}' must be { logicalOperator, groups: [{ logicalOperator, conditions: [{ field, operator, value }] }] }`);
    }
    const seen = new Map<string, string>();
    for (const [k, c] of Object.entries<any>(ei.conditions)) {
      const sig = conditionsSignature(c);
      if (sig && seen.has(sig)) e("DUPLICATE_CONDITIONS", `Router ${n.id}: branches '${seen.get(sig)}' and '${k}' have identical conditions`);
      else if (sig) seen.set(sig, k);
    }
    for (const b of ei.branches) if (b && !b.isDefault && !ei.conditions[b.id]) w("MISSING_CONFIG", `Branch '${b.name}' of ${n.id} has no conditions`, "set_branch_conditions");
    return;
  }
  if (isLoop(n)) {
    if (!ei || ei.loopType !== "FOR_EACH" || typeof ei.items !== "string" || !Array.isArray(ei.branches) || ei.branches[0]?.id !== "body") e("EXECUTION_INFO_SHAPE", `Loop ${n.id} needs executionInfo { loopType: FOR_EACH, items, branches: [{ id: 'body' }] }`);
    else if (!/^\$\{.+\}$/.test(ei.items.trim())) w("MISSING_CONFIG", `Loop ${n.id} has no items expression`, "configure_loop with items like ${node_1.output.items}");
    return;
  }
  if (ei?.plugin || n.type === NodeType.ACTION) {
    // Canvas-saved pieces may omit empty auth/config (seen in shipped templates); only these two are load-bearing.
    if (!ei?.plugin?.id || !ei.actionName || (ei.config !== undefined && (typeof ei.config !== "object" || Array.isArray(ei.config)))) {
      e("EXECUTION_INFO_SHAPE", `Piece action ${n.id} needs executionInfo { actionName, plugin{id,name,version}, auth{connectionId}, config{} }`);
      return;
    }
    const entry = catalog.resolve(`${ei.plugin.id}.${ei.actionName}`);
    if (!entry) return;
    // The catalog snapshot is approximate: only wrong value types are errors; unknown fields/enum values warn.
    const problems = checkConfig(entry.configSchema, ei.config ?? {});
    const missing = problems.filter((p) => p.kind === "required");
    for (const p of problems.filter((x) => x.kind === "type")) e("INVALID_CONFIG", `${n.id}: ${p.message}`);
    for (const p of problems.filter((x) => x.kind === "unknown" || x.kind === "enum")) w("CONFIG_SCHEMA", `${n.id}: ${p.message}`);
    if (missing.length) w("MISSING_CONFIG", `${n.id} is missing: ${missing.map((m) => m.field).join(", ")}`, "configure_node");
    if (entry.needsConnection && !ei.auth?.connectionId) w("MISSING_CONNECTION", `${n.id} has no connectionId`, "configure_node with connectionId");
    const blocked = entry.id === RUN_CODE_ID && typeof ei.config?.code === "string" ? blockedCodePattern(ei.config.code) : undefined;
    if (blocked) e("BLOCKED_CODE_PATTERN", `Code step ${n.id} uses ${blocked}`);
    return;
  }
  switch (n.data.id) {
    case NodeId.CODE: {
      const code = ei?.config?.sourceCode?.code;
      if (typeof code !== "string") e("EXECUTION_INFO_SHAPE", `Code node ${n.id} needs executionInfo.config.sourceCode.code`);
      else {
        const blocked = blockedCodePattern(code);
        if (blocked) e("BLOCKED_CODE_PATTERN", `Code node ${n.id} uses ${blocked}`);
        if (!code.trim()) w("MISSING_CONFIG", `Code node ${n.id} is empty`);
      }
      return;
    }
    case NodeId.PROMPT: {
      const c = ei?.config;
      if (!c || typeof c.template !== "string") e("EXECUTION_INFO_SHAPE", `Prompt node ${n.id} needs executionInfo.config { template, variables }`);
      else {
        if (!c.template.trim()) w("MISSING_CONFIG", `Prompt node ${n.id} has no template`);
        for (const k of Object.keys(c.variables ?? {})) if (!PROMPT_VAR_RE.test(k)) e("INVALID_CONFIG", `Prompt variable '${k}' has an invalid name`);
      }
      return;
    }
    case NodeId.SET_VARIABLE: {
      const v = ei?.config?.variables;
      if (!v || typeof v !== "object") e("EXECUTION_INFO_SHAPE", `Set-variable node ${n.id} needs executionInfo.config.variables`);
      else {
        if (!Object.keys(v).length) w("MISSING_CONFIG", `Set-variable node ${n.id} declares no variables`);
        for (const k of Object.keys(v)) if (!SET_VAR_RE.test(k)) e("INVALID_CONFIG", `Variable '${k}' has an invalid name`);
        // The canvas edits values as text; a non-string value crashes the node panel when it opens.
        for (const [k, val] of Object.entries(v)) if (typeof val !== "string") e("INVALID_CONFIG", `Variable '${k}' of ${n.id} must be a string (found ${val === null ? "null" : Array.isArray(val) ? "array" : typeof val}); the editor cannot open non-text values`);
      }
      return;
    }
    case NodeId.WAIT: {
      if (!ei?.waitType) {
        e("EXECUTION_INFO_SHAPE", `Wait node ${n.id} needs executionInfo.waitType`);
        return;
      }
      const issue = waitIssue(ei);
      if (issue) e("INVALID_CONFIG", `Wait node ${n.id}: ${issue.message}`);
      return;
    }
  }
  if (isTrigger(n) && n.data.category === "cat_scheduled") {
    // Required schedule fields come from the live trigger definition, not a hardcoded list.
    const required = catalog.resolve(n.data.id)?.configSchema.required ?? [];
    const set = n.data.parameters?.eventData?.simple_schedule?.scheduleConfig ?? {};
    const missing = required.filter((k) => set[k] === undefined || set[k] === "");
    if (missing.length) w("MISSING_CONFIG", `Schedule trigger ${n.id} is missing: ${missing.join(", ")}`, `configure_node with ${missing.join(", ")}`);
  }
}

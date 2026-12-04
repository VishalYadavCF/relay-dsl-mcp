import { RUN_CODE_ID } from "../catalog/builtin.js";
import { checkConfig } from "../catalog/catalog.js";
import { CatalogEntry } from "../catalog/types.js";
import { DslNode, NodeId, NodeType } from "../dsl/types.js";
import { OpError } from "./errors.js";

// Mirrors CodeNodeConfiguration/constants.ts at commonwebapp origin/master@77c234aa2.
export const BLOCKED_CODE_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\bfetch\s*\(/, label: "fetch()" },
  { re: /\bXMLHttpRequest\b/, label: "XMLHttpRequest" },
  { re: /\baxios\b/, label: "axios" },
  { re: /\bWebSocket\b/, label: "WebSocket" },
  { re: /\bsendBeacon\b/, label: "navigator.sendBeacon" },
  { re: /require\s*\(\s*['"](https?|axios)['"]\s*\)/, label: "require('http'|'https'|'axios')" },
  { re: /import\s*(?:[\s\S]*?from\s*)?['"]https?:\/\//, label: "remote import" },
];

export const PROMPT_VAR_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const SET_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The canvas edits every Set Variable value as text (SetVariableConfiguration reads them as Record<string, string>
 * and tokenises each with String methods), so a boolean, number or object saved here crashes the node panel.
 * Scalars convert losslessly ("true", "500") and are accepted; objects and arrays cannot, so they are refused with
 * a message that tells the caller to pass JSON as a quoted string instead.
 */
export function toTextVariables(variables: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(variables)) {
    if (v === null || v === undefined) out[k] = "";
    else if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
    else throw bad(`variables.${k}`, `Variable '${k}' must be text, not ${Array.isArray(v) ? "an array" : "an object"}. Pass it as a string (for JSON, a quoted JSON string).`, NodeId.SET_VARIABLE);
  }
  return out;
}

const bad = (field: string, message: string, nodeType: string) =>
  new OpError("INVALID_CONFIG", message, `Call get_node_type({ ids: ["${nodeType}"] }) for the config schema. Field: ${field}`);

/** Mirrors WaitNodeConfiguration save-time checks. */
export function waitIssue(w: Record<string, any>): { field: string; message: string } | undefined {
  if (w.waitType === "duration") return Number(w.durationValue) > 0 ? undefined : { field: "durationValue", message: "Duration must be a positive number" };
  if (w.waitType === "scheduled_date") {
    const v = String(w.scheduledDateVar ?? "").trim();
    if (!v) return { field: "scheduledDateVar", message: "scheduledDateVar is required for a scheduled wait" };
    if (!/^\$\{.+\}$/.test(v) && isNaN(new Date(v).getTime())) return { field: "scheduledDateVar", message: `'${v}' is neither a \${...} reference nor a valid date` };
    if (w.offsetDirection !== "exact" && !(Number(w.offsetValue) > 0)) return { field: "offsetValue", message: "Offset must be a positive number" };
    return undefined;
  }
  return { field: "waitType", message: "waitType must be 'duration' or 'scheduled_date'" };
}

export function blockedCodePattern(code: string): string | undefined {
  return BLOCKED_CODE_PATTERNS.find((p) => p.re.test(code))?.label;
}

/** Writes `config` into the node at the places the canvas uses for this node kind. */
export function configureNode(node: DslNode, entry: CatalogEntry | undefined, config: Record<string, unknown>) {
  const kindId = node.data?.id;

  if (node.type === NodeType.TRIGGER) {
    if (!entry) throw new OpError("UNKNOWN_NODE_TYPE", `Trigger type '${kindId}' is not in the catalog`, "Replace it with set_trigger.");
    const problems = checkConfig(entry.configSchema, config, { partial: true });
    if (problems.length) throw bad(problems[0].field, problems.map((p) => p.message).join("; "), entry.id);
    const params = (node.data.parameters ??= {});
    if (entry.category === "cat_scheduled") {
      // The canvas stores a schedule as eventData.simple_schedule.scheduleConfig. Each config key is one
      // scheduleConfig field, and only keys the live trigger declares are written.
      const ev = (params.eventData ??= {});
      const prev = ev.simple_schedule ?? {};
      const known = Object.keys(entry.configSchema.properties);
      const given = Object.fromEntries(Object.entries(config).filter(([k]) => known.includes(k)));
      ev.simple_schedule = {
        event_type: entry.trigger?.eventData.event_type,
        displayName: entry.name,
        inputTemplate: null,
        ...prev,
        scheduleConfig: { ...(prev.scheduleConfig ?? {}), ...given },
      };
    }
    if (config.conditions !== undefined) params.conditions = config.conditions;
    if (config.conditionLogic !== undefined) params.conditionLogic = config.conditionLogic;
    return;
  }

  if (node.executionInfo?.plugin) {
    if (!entry) throw new OpError("UNKNOWN_NODE_TYPE", `Piece action for ${node.id} is not in the catalog`, "list_node_types shows supported actions.");
    // Array fields (e.g. gmail receiver) accept a single string, stored as a one-element array like the canvas.
    config = Object.fromEntries(Object.entries(config).map(([k, v]) => [k, entry.configSchema.properties[k]?.type === "array" && typeof v === "string" ? [v] : v]));
    const problems = checkConfig(entry.configSchema, config, { partial: true });
    if (problems.length) throw bad(problems[0].field, problems.map((p) => p.message).join("; "), entry.id);
    const { connectionId: rawConn, connection: rawConnection, ...fields } = config as Record<string, unknown>;
    // ap-executor refuses network use in run_code at run time; say so while drafting instead.
    const blocked = entry.id === RUN_CODE_ID && typeof fields.code === "string" ? blockedCodePattern(fields.code) : undefined;
    if (blocked) throw new OpError("BLOCKED_CODE_PATTERN", `Code uses a blocked network API: ${blocked}`, `${RUN_CODE_ID} has no network access; use an HTTP piece action (http.send_request) for calls.`, node.id);
    const given = rawConn !== undefined ? rawConn : rawConnection;
    // Canvas-saved connection ids are numbers (e.g. 40) and are mirrored into config.connection.
    const connectionId = typeof given === "string" && /^\d+$/.test(given) ? Number(given) : given;
    const ei = node.executionInfo;
    ei.config = { ...(ei.config ?? {}), ...fields };
    if (connectionId !== undefined) {
      ei.auth = { connectionId };
      ei.config.connection = connectionId;
    }
    const meta = node.data.parameters?._meta;
    node.data.parameters = { ...ei.config, ...(meta && { _meta: meta }) };
    return;
  }

  switch (kindId) {
    case NodeId.CODE: {
      const cur = node.executionInfo?.config ?? {};
      const code = (config.code as string | undefined) ?? cur.sourceCode?.code ?? "";
      if (typeof code !== "string" || !code.trim()) throw bad("code", "Code must not be empty", NodeId.CODE);
      const blocked = blockedCodePattern(code);
      if (blocked) throw new OpError("BLOCKED_CODE_PATTERN", `Code uses a blocked network API: ${blocked}`, "Code nodes cannot make network calls; use an HTTP piece action (http.send_request) instead.", node.id);
      const args = (config.arguments as Record<string, unknown> | undefined) ?? cur.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) throw bad("arguments", "arguments must be an object of name → value", NodeId.CODE);
      node.executionInfo = { ...(node.executionInfo ?? {}), config: { sourceCode: { code }, arguments: args } };
      return;
    }
    case NodeId.PROMPT: {
      const cur = node.executionInfo?.config ?? {};
      const template = (config.template as string | undefined) ?? cur.template ?? "";
      const variables = (config.variables as Record<string, unknown> | undefined) ?? cur.variables ?? {};
      if (!String(template).trim()) throw bad("template", "Prompt template is required", NodeId.PROMPT);
      for (const k of Object.keys(variables)) if (!PROMPT_VAR_RE.test(k)) throw bad("variables", `Invalid variable name '${k}' (must match ${PROMPT_VAR_RE})`, NodeId.PROMPT);
      node.executionInfo = { ...(node.executionInfo ?? {}), config: { template, variables } };
      return;
    }
    case NodeId.SET_VARIABLE: {
      const variables = config.variables as Record<string, unknown> | undefined;
      if (!variables || typeof variables !== "object" || !Object.keys(variables).length) throw bad("variables", "At least one variable is required", NodeId.SET_VARIABLE);
      for (const k of Object.keys(variables)) if (!SET_VAR_RE.test(k)) throw bad("variables", `Invalid variable name '${k}' (must match ${SET_VAR_RE})`, NodeId.SET_VARIABLE);
      node.executionInfo = { ...(node.executionInfo ?? {}), config: { variables: toTextVariables(variables) } };
      return;
    }
    case NodeId.WAIT: {
      const problems = entry ? checkConfig(entry.configSchema, config, { partial: true }) : [];
      if (problems.length) throw bad(problems[0].field, problems.map((p) => p.message).join("; "), NodeId.WAIT);
      const merged: Record<string, any> = { ...(node.executionInfo ?? {}), ...config };
      const w =
        merged.waitType === "scheduled_date"
          ? merged.offsetDirection === "exact"
            ? { waitType: merged.waitType, dateInputMode: merged.dateInputMode, scheduledDateVar: merged.scheduledDateVar, offsetDirection: "exact" }
            : { waitType: merged.waitType, dateInputMode: merged.dateInputMode, scheduledDateVar: merged.scheduledDateVar, offsetValue: merged.offsetValue, offsetUnit: merged.offsetUnit, offsetDirection: merged.offsetDirection }
          : { waitType: "duration", durationValue: String(merged.durationValue ?? "5"), durationUnit: merged.durationUnit ?? "minutes" };
      const waitProblem = waitIssue(w);
      if (waitProblem) throw bad(waitProblem.field, waitProblem.message, NodeId.WAIT);
      node.executionInfo = w;
      return;
    }
    case NodeId.DATA_FETCHER: {
      const inputTemplate = config.inputTemplate as string | undefined;
      if (!inputTemplate) throw new OpError("INVALID_CONFIG", "Data Fetcher needs inputTemplate", "Pass { inputTemplate, lookbackValue?, lookbackUnit? }.", node.id);
      const unit = config.lookbackUnit as string | undefined;
      node.executionInfo = {
        actionName: "database-fetch",
        inputTemplate,
        timeRange: unit ? { enabled: true, lookbackValue: Number(config.lookbackValue ?? 1), lookbackUnit: unit } : { enabled: false, lookbackValue: null, lookbackUnit: null },
      };
      return;
    }
    default:
      throw new OpError("INVALID_CONFIG", `Node ${node.id} (${kindId}) has no configurable fields`, "Only trigger, piece action, code, prompt, set-variable, wait and data fetcher nodes take configure_node.", node.id);
  }
}

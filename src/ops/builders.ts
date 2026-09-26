import { CatalogEntry } from "../catalog/types.js";
import { DslNode, LOOP_BODY_BRANCH, NodeId, NodeType } from "../dsl/types.js";
import { Conditions } from "./schemas.js";

// Node factories. Shapes mirror what commonwebapp origin/master@77c234aa2 persists
// (useWorkflow addNode / buildConvergenceNode / buildApprovalSetup, then convertIWorkflowNodeToCommonNode).

const at = { x: 0, y: 0 };

// Icons/descriptions exactly as the canvas persists them (observed in canvas-built workflow 28001, gamma).
export const CANVAS_ICONS = {
  router: "data:image/svg+xml;base64,PCFET0NUWVBFIHN2ZyBQVUJMSUMgIi0vL1czQy8vRFREIFNWRyAxLjEvL0VOIiAiaHR0cDovL3d3dy53My5vcmcvR3JhcGhpY3MvU1ZHLzEuMS9EVEQvc3ZnMTEuZHRkIj4KCjwhLS0gVXBsb2FkZWQgdG86IFNWRyBSZXBvLCB3d3cuc3ZncmVwby5jb20sIFRyYW5zZm9ybWVkIGJ5OiBTVkcgUmVwbyBNaXhlciBUb29scyAtLT4KPHN2ZyB3aWR0aD0iODAwcHgiIGhlaWdodD0iODAwcHgiIHZpZXdCb3g9IjAgMCAxNiAxNiIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KCjxnIGlkPSJTVkdSZXBvX2JnQ2FycmllciIgc3Ryb2tlLXdpZHRoPSIwIi8+Cgo8ZyBpZD0iU1ZHUmVwb190cmFjZXJDYXJyaWVyIiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4KCjxnIGlkPSJTVkdSZXBvX2ljb25DYXJyaWVyIj4gPHBhdGggZD0iTTEgMi4wMDAwMUwyIDFMMTQgNVY3TDEwLjAxMDIgOC41OTU5NUwxNC43MDcxIDEzLjI5MjlMMTMuMjkyOSAxNC43MDcxTDguNTk1OTQgMTAuMDEwMkw3IDE0SDVMMSAyLjAwMDAxWiIgZmlsbD0iIzY5MzBDQSIvPiA8L2c+Cgo8L3N2Zz4=",
  loop: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0Ij48ZyBmaWxsPSJub25lIiBzdHJva2U9IiM2OTMwQ0EiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNMyA5VjhhNCA0IDAgMCAxIDQtNGgxMyIvPjxwYXRoIGQ9Ik0xNiAxbDQgMy00IDMiLz48cGF0aCBkPSJNMjEgMTV2MWE0IDQgMCAwIDEtNCA0SDQiLz48cGF0aCBkPSJNOCAyM2wtNC0zIDQtMyIvPjwvZz48L3N2Zz4K",
  end: "data:image/svg+xml;base64,ICA8c3ZnCiAgICB3aWR0aD0iMjUiCiAgICBoZWlnaHQ9IjI1IgogICAgdmlld0JveD0iMCAwIDI0IDI0IgogICAgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIgogID4KICAgIDxwYXRoCiAgICAgIGQ9Ik02IDZoMTJ2MTJINnoiCiAgICAgIGZpbGw9IiMwMEEzMzEiCiAgICAvPgogIDwvc3ZnPg==",
};

export const APPROVAL_DECISION_PATH = "output.response.body.decision";
export const isApprovalAction = (e: CatalogEntry) => e.kind === "piece_action" && (e.piece?.actionName ?? "").toLowerCase().includes("request_approval");

export function pieceNode(id: string, e: CatalogEntry, name?: string): DslNode {
  const p = e.piece!;
  const meta = {
    pieceName: p.pieceName,
    pieceDisplayName: p.pieceDisplayName,
    pieceLogoUrl: p.pieceLogoUrl,
    actionName: p.actionName,
    actionDisplayName: p.actionDisplayName,
    pieceVersion: p.pieceVersion,
  };
  return {
    id,
    type: NodeType.ACTION,
    position: at,
    data: {
      id: `${p.pieceName}-${p.actionName}`,
      name: name ?? p.pieceDisplayName,
      displayName: p.pieceDisplayName,
      description: p.actionDisplayName,
      type: NodeType.ACTION,
      icon: p.pieceLogoUrl,
      version: 1,
      properties: [],
      parameters: { _meta: meta },
    },
    executionInfo: {
      actionName: p.actionName,
      plugin: { id: p.pieceName, name: p.pieceDisplayName, version: p.pieceVersion },
      auth: { connectionId: null },
      config: {},
      metadata: { continueOnFailure: false, retryOnError: false },
    },
  };
}

export function triggerNode(id: string, e: CatalogEntry): DslNode {
  const t = e.trigger!;
  return {
    id,
    type: NodeType.TRIGGER,
    position: at,
    data: {
      id: e.id,
      name: e.name,
      displayName: e.name,
      description: t.description,
      type: NodeType.TRIGGER,
      category: t.category,
      icon: "default",
      version: 1,
      inputs: [],
      outputs: [],
      properties: [],
      parameters: {
        eventData: structuredClone(t.eventData),
        conditions: [],
        conditionLogic: [],
        ...(t.triggerGroup && { triggerGroup: structuredClone(t.triggerGroup) }),
      },
    },
  };
}

export function dataFetcherNode(id: string): DslNode {
  return {
    id,
    type: NodeType.DATA_FETCHER,
    position: at,
    data: {
      id: NodeId.DATA_FETCHER,
      name: "Data Fetcher",
      displayName: "Data Fetcher",
      description: "Fetch data for the scheduled agent",
      type: NodeType.DATA_FETCHER,
      icon: "",
      version: 1,
      properties: [],
      parameters: {},
    },
  };
}

const BUILTIN_DATA: Record<string, { name: string; displayName: string; description: string; type: string; category: string; icon: string }> = {
  [NodeId.CODE]: { name: "Code", displayName: "Code", description: "Write and execute custom JavaScript to transform data or run logic", type: NodeType.CODE, category: "utils", icon: "https://cdn.activepieces.com/pieces/code.png" },
  [NodeId.PROMPT]: { name: "Prompt generator", displayName: "Prompt", description: "Prompt generator", type: NodeType.PROMPT, category: "utils", icon: "" },
  [NodeId.SET_VARIABLE]: { name: "Set Variable", displayName: "Set Variable", description: "Set Variable", type: NodeType.SET_VARIABLE, category: "utils", icon: "" },
  [NodeId.WAIT]: { name: "Wait", displayName: "Wait", description: "Pause the agent for a specified duration before continuing", type: NodeType.WAIT, category: "wait", icon: "default" },
};

export const DEFAULT_CODE = "export const code = (input) => {\n  return input;\n};";

export function builtinNode(id: string, builtinId: string, name?: string): DslNode {
  const d = BUILTIN_DATA[builtinId];
  const node: DslNode = {
    id,
    type: d.type,
    position: at,
    data: { id: builtinId, name: name ?? d.name, displayName: d.displayName, description: d.description, type: d.type, category: d.category, icon: d.icon, version: 1, properties: [], parameters: {} },
  };
  if (builtinId === NodeId.WAIT) node.executionInfo = { waitType: "duration", durationValue: "5", durationUnit: "minutes" };
  if (builtinId === NodeId.CODE) node.executionInfo = { config: { sourceCode: { code: DEFAULT_CODE }, arguments: {} } };
  if (builtinId === NodeId.PROMPT) node.executionInfo = { config: { template: "", variables: {} } };
  if (builtinId === NodeId.SET_VARIABLE) node.executionInfo = { config: { variables: {} } };
  return node;
}

export function routerNode(id: string, branches: { id: string; name: string; isDefault?: boolean }[], conditions: Record<string, unknown>, executionType: string, name?: string): DslNode {
  return {
    id,
    type: NodeType.ROUTER,
    position: at,
    data: {
      id: NodeId.ROUTER,
      name: name ?? "Router",
      displayName: "Router",
      description: "Route agent to different paths based on conditions",
      type: NodeType.ROUTER,
      icon: CANVAS_ICONS.router,
      version: 1,
      properties: [],
      parameters: {},
    },
    executionInfo: { branches, conditions, executionType },
  };
}

export function loopNode(id: string, items: string, loopType: string, name?: string): DslNode {
  return {
    id,
    type: NodeType.LOOP,
    position: at,
    data: {
      id: NodeId.LOOP,
      name: name ?? "Loop",
      displayName: "Loop",
      description: "Repeat a set of steps for each item",
      type: NodeType.LOOP,
      icon: CANVAS_ICONS.loop,
      version: 1,
      properties: [],
      parameters: {},
    },
    executionInfo: { loopType, items, branches: [{ ...LOOP_BODY_BRANCH }], children: [] },
  };
}

export function convergenceNode(id: string, ownerId: string, isLoopEnd: boolean): DslNode {
  const label = isLoopEnd ? "Loop end" : "Merge";
  const type = isLoopEnd ? NodeType.LOOP_END : NodeType.MERGE;
  return {
    id,
    type,
    position: at,
    data: {
      id: isLoopEnd ? NodeId.LOOP_END : NodeId.MERGE,
      name: label,
      displayName: label,
      label,
      description: isLoopEnd ? "Marks the end of the loop body" : "All branches converge here",
      type,
      icon: "",
      version: 1,
      properties: [],
      parameters: { _meta: { nodeType: type, category: "flow" } },
    },
    [isLoopEnd ? "_ownerLoopId" : "_ownerRouterId"]: ownerId,
  };
}

export function branchEndNode(id: string, mergeId: string): DslNode {
  return {
    id,
    type: NodeType.END,
    position: at,
    data: {
      id: NodeId.END,
      name: "Terminate",
      displayName: "Terminate",
      description: "Stop this branch here without running further steps",
      type: NodeType.END,
      category: "flow",
      icon: "",
      version: 1,
      properties: [],
      parameters: {},
    },
    _mergeNodeId: mergeId,
  };
}

let condSeq = 0;
export function toRouterConditions(c: Conditions, branchId: string) {
  const suffix = `${branchId}-${++condSeq}`;
  return {
    logicalOperator: "OR",
    groups: [
      {
        id: `group-${suffix}`,
        logicalOperator: c.match === "any" ? "OR" : "AND",
        conditions: c.rules.map((r, i) => ({ id: `cond-${suffix}-${i + 1}`, field: r.field, operator: r.operator, value: r.value ?? "" })),
      },
    ],
  };
}

export function approvalConditions(approvalNodeId: string) {
  const field = `\${${approvalNodeId}.${APPROVAL_DECISION_PATH}}`;
  const one = (b: string, value: string) => ({
    logicalOperator: "OR",
    groups: [{ id: `group-${b}`, logicalOperator: "AND", conditions: [{ id: `cond-${b}`, field, operator: "equals", value }] }],
  });
  return {
    branches: [
      { id: "branch-approved", name: "Approved" },
      { id: "branch-rejected", name: "Rejected", isDefault: true },
    ],
    conditions: { "branch-approved": one("branch-approved", "APPROVED"), "branch-rejected": one("branch-rejected", "REJECTED") },
  };
}

/** Comparable form of branch conditions, order-independent (mirrors RouterConfiguration getBranchSignature). */
const NO_VALUE_OPERATORS = ["is_empty", "is_not_empty"];
export function conditionsSignature(c: any): string {
  if (!c || !Array.isArray(c.groups)) return "";
  return c.groups
    .flatMap((g: any) => (Array.isArray(g?.conditions) ? g.conditions : []))
    .filter((x: any) => x?.field && x?.operator && (NO_VALUE_OPERATORS.includes(x.operator) || (x.value !== undefined && x.value !== "")))
    .map((x: any) => `${x.field}|${x.operator}|${String(x.value ?? "")}`)
    .sort()
    .join("&&");
}

/** Is this router the auto-added Approval Router of an approval step? */
export const isApprovalRouterNode = (n: { executionInfo?: Record<string, any> }) => {
  const ids = (n.executionInfo?.branches ?? []).map((b: any) => b.id);
  return ids.includes("branch-approved") && ids.includes("branch-rejected") && JSON.stringify(n.executionInfo?.conditions ?? {}).includes(APPROVAL_DECISION_PATH);
};

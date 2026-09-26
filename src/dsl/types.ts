// Stored (backend) shape of Relay's workflowUiDsl, as produced by the canvas save path
// (convertWorkflowToCommon at commonwebapp origin/master@77c234aa2).

export const NodeType = {
  START: "start",
  END: "end",
  TRIGGER: "trigger",
  ACTION: "action.node",
  ROUTER: "router",
  MERGE: "merge",
  LOOP: "loop",
  LOOP_END: "loop_end",
  WAIT: "action.wait",
  DATA_FETCHER: "data_fetcher.node",
  CODE: "js_code",
  PROMPT: "prompt",
  SET_VARIABLE: "set_variable",
} as const;

export const NodeId = {
  START: "start",
  END: "end",
  ROUTER: "router",
  MERGE: "merge",
  LOOP: "loop",
  LOOP_END: "loop-end",
  WAIT: "wait-node",
  DATA_FETCHER: "data_fetcher",
  CODE: "code-node",
  PROMPT: "prompt-generator-node",
  SET_VARIABLE: "set-variable-node",
  SCHEDULE_TRIGGER: "schedule-trigger",
} as const;

export const NODE_ID_PREFIX = "node_";
export const BRANCH_END_ID_PREFIX = "end-";
export const EDGE_ID_PREFIX = "edge-";
export const LOOP_BODY_BRANCH = { id: "body", name: "Loop body" } as const;

export interface NodeData {
  id: string;
  name?: string;
  displayName?: string;
  description?: string;
  type?: string;
  category?: string;
  icon?: string;
  version?: number;
  label?: string;
  properties?: unknown[];
  parameters?: Record<string, any>;
  [key: string]: unknown;
}

export interface DslNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: NodeData;
  executionInfo?: Record<string, any>;
  parentRouterId?: string;
  parentBranchId?: string;
  parentBranchNodeType?: string;
  _ownerRouterId?: string;
  _ownerLoopId?: string;
  _mergeNodeId?: string;
  [key: string]: unknown;
}

export interface DslEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface WorkflowDsl {
  version?: number;
  metadata?: { displayName?: string; name?: string; description?: string; [k: string]: unknown };
  nodes: DslNode[];
  edges: DslEdge[];
  chatSessionRoomId?: string;
  [key: string]: unknown;
}

export interface Workflow {
  id: string;
  displayName: string;
  description?: string;
  dsl: WorkflowDsl;
}

// As persisted by the canvas for the main end node.
export const END_ICON = "data:image/svg+xml;base64,ICA8c3ZnCiAgICB3aWR0aD0iMjUiCiAgICBoZWlnaHQ9IjI1IgogICAgdmlld0JveD0iMCAwIDI0IDI0IgogICAgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIgogID4KICAgIDxwYXRoCiAgICAgIGQ9Ik02IDZoMTJ2MTJINnoiCiAgICAgIGZpbGw9IiMwMEEzMzEiCiAgICAvPgogIDwvc3ZnPg==";

export const branchHandle = (blockId: string, branchId: string) => `${blockId}-output-${branchId}`;

export const parseBranchHandle = (handle: string | null | undefined): { blockId: string; branchId: string } | null => {
  if (!handle) return null;
  const m = handle.match(/^(.+)-output-(.+)$/);
  return m ? { blockId: m[1], branchId: m[2] } : null;
};

export function emptyDsl(displayName: string, description = ""): WorkflowDsl {
  return {
    version: 1,
    metadata: { displayName, description },
    nodes: [
      {
        id: "start",
        type: NodeType.START,
        position: { x: 250, y: 100 },
        data: { id: NodeId.START, name: "Add a trigger here", displayName: "Add a trigger here", type: NodeType.START, version: 1, icon: "default", properties: [], parameters: {} },
      },
      {
        id: "end",
        type: NodeType.END,
        position: { x: 250, y: 300 },
        data: { id: NodeId.END, name: "End", displayName: "End", description: "", type: NodeType.END, version: 1, icon: END_ICON, properties: [], parameters: {} },
      },
    ],
    edges: [{ id: `${EDGE_ID_PREFIX}start-end`, source: "start", target: "end" }],
  };
}

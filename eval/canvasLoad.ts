// VENDORED from commonwebapp origin/master@77c234aa2 (see eval/VENDORED.md):
//   workflow-builder/src/utils/workflowStorage/utils.ts  → merchantDslToWorkflow
//   workflow-builder/common/src/types/node/utils.ts      → convertCommonNodeToIWorkflowNode
// Used only for the eval `loads` metric: does the saved DSL survive the canvas load path?

export function merchantDslToWorkflow(merchantDsl: Record<string, unknown> | undefined, workflowId: string, name?: string, description?: string) {
  if (!merchantDsl || typeof merchantDsl !== "object") return { id: workflowId, displayName: name ?? "Agent", description, nodes: [], edges: [] };
  const metadata = merchantDsl.metadata as Record<string, unknown> | undefined;
  const nodes = Array.isArray(merchantDsl.nodes) ? merchantDsl.nodes : [];
  const edges = Array.isArray(merchantDsl.edges) ? merchantDsl.edges : [];
  const metaName = metadata && typeof metadata.name === "string" ? metadata.name : name;
  const metaDesc = metadata && typeof metadata.description === "string" ? metadata.description : description;
  const chatSessionRoomId = typeof merchantDsl.chatSessionRoomId === "string" ? merchantDsl.chatSessionRoomId : undefined;
  return { id: workflowId, displayName: metaName ?? "Agent", description: metaDesc, nodes, edges, ...(chatSessionRoomId && { chatSessionRoomId }) };
}

export const convertCommonNodeToIWorkflowNode = (node: any) => {
  const { id, name, type, position, data, config, parameters: _p, ...rest } = node;
  const dataId = data?.id;
  return {
    ...rest,
    id,
    name: typeof data?.name === "string" ? data.name : type || "Node",
    type,
    position: { x: position.x, y: position.y },
    parameters: data?.parameters ?? config ?? {},
    data: {
      ...data,
      id: dataId,
      name: typeof data?.name === "string" ? data.name : type || "Node",
      displayName: typeof data?.displayName === "string" ? data.displayName : typeof data?.name === "string" ? data.name : type || "Node",
      description: typeof data?.description === "string" ? data.description : "",
      version: 1,
      type,
      icon: typeof data?.icon === "string" && data.icon !== "default" ? data.icon : data?.parameters?._meta?.pieceLogoUrl || "default",
    },
  };
};

/** true when the canvas load path accepts the DSL without throwing. */
export function loadsInCanvas(dsl: unknown): { ok: boolean; error?: string } {
  try {
    const wf = merchantDslToWorkflow(dsl as Record<string, unknown>, "eval");
    (wf.nodes as unknown[]).map(convertCommonNodeToIWorkflowNode);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

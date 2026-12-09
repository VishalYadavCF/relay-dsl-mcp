import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";
import { Catalog } from "../catalog/catalog.js";
import { NodeType, Workflow } from "../dsl/types.js";
import { applyOperations, withVersionBump } from "../engine.js";
import { FlatOperationSchema, OP_DESCRIPTIONS, OP_NAMES, OpName, OpShapes, Operation, OperationSchema } from "../ops/schemas.js";
import { resolveReferences } from "../run/references.js";
import { ApiStore, StoreError, WorkflowStore } from "../store/index.js";
import { validate } from "../validate/validate.js";
import type { TestActionResult, WfcdClient } from "../wfcd.js";
import { nodeDetails, renderTree } from "../view/tree.js";

const GUIDE =
  "Relay workflows are a vertical flow: trigger → steps → end, with router blocks (branches that re-join at a merge) and loop blocks (a body that ends at a loop_end). " +
  "You never write edges, ids of new nodes, positions or branch wiring — the server does that deterministically. " +
  "Address places with anchors: { after: nodeId } | { before: nodeId } | { inBlock: { blockId, branchId? }, at: 'start'|'end' }. " +
  "Reference data with ${<nodeId>.output.<path>}, ${workflow.variables.<name>}, or inside a loop body ${<loopId>.output.item}. " +
  "Call get_workflow first; use list_node_types / get_node_type to pick node types and config fields.";

type Json = Record<string, unknown>;
const text = (payload: Json, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload, null, 1) }], ...(isError && { isError: true }) });

async function load(store: WorkflowStore, id: string) {
  try {
    return await store.get(id);
  } catch (e) {
    throw e instanceof StoreError ? e : new StoreError(String((e as Error)?.message ?? e));
  }
}

function storeFail(e: unknown) {
  return text({ ok: false, errors: [{ code: "STORE_ERROR", message: String((e as Error)?.message ?? e), hint: "Check the workflowId; if it persists the backend is unavailable." }] }, true);
}

/** Optional JSONL audit of every tool call (RELAY_CALL_LOG), used by the eval for exact per-run metrics. */
function logged(server: McpServer): McpServer["registerTool"] {
  const path = process.env.RELAY_CALL_LOG;
  const register = server.registerTool.bind(server) as any;
  if (!path) return register;
  return ((name: string, config: any, cb: any) =>
    register(name, config, async (args: any, extra: any) => {
      const started = Date.now();
      const res = await cb(args, extra);
      let body: any;
      try {
        body = JSON.parse(res.content?.[0]?.text ?? "{}");
      } catch {
        body = {};
      }
      const entry = { ts: new Date().toISOString(), ms: Date.now() - started, tool: name, workflowId: args?.workflowId, ok: !res.isError, errors: (body.errors ?? []).map((e: any) => e.code), ...(name === "apply_operations" && { ops: (args?.operations ?? []).map((o: any) => o.op) }) };
      try {
        appendFileSync(path, JSON.stringify(entry) + "\n");
      } catch {
        /* audit is best-effort */
      }
      return res;
    })) as any;
}

export function registerTools(mcp: McpServer, store: WorkflowStore, catalog: Catalog, wfcd: WfcdClient) {
  const server = { registerTool: logged(mcp) };
  const view = (wf: Workflow) => renderTree(wf, validate(wf.dsl, catalog));

  async function mutate(workflowId: string, ops: Operation[], dryRun = false) {
    let wf: Workflow;
    try {
      wf = await load(store, workflowId);
    } catch (e) {
      return storeFail(e);
    }
    const r = applyOperations(wf.dsl, ops, catalog);
    if (r.ok === false) return text({ ok: false, errors: r.errors, note: "Nothing was saved." }, true);
    const next = withVersionBump(wf, r.dsl);
    if (!dryRun) {
      try {
        await store.save(next);
      } catch (e) {
        return storeFail(e);
      }
    }
    return text({ ok: true, ...(dryRun && { dryRun: true, note: "Validated only; nothing was saved." }), created: r.created, warnings: r.warnings.map((w) => `${w.code}${w.nodeId ? ` (${w.nodeId})` : ""}: ${w.message}`), view: view(next) });
  }

  // ── shared read tools ───────────────────────────────────────────────────────
  server.registerTool(
    "list_node_types",
    {
      description: "List available node types (lightweight: id, name, kind, category, summary). Use get_node_type for config schemas.",
      inputSchema: {
        kind: z.enum(["trigger", "piece_action", "builtin"]).optional(),
        category: z.string().optional(),
        query: z.string().optional().describe("Case-insensitive text filter"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ kind, category, query }) => text({ nodeTypes: catalog.list({ kind, category, query }) }),
  );

  server.registerTool(
    "get_node_type",
    {
      description: "Full details for up to 5 node types: config schema, which fields accept ${...} references, whether a connectionId is needed, an example config and structural side effects.",
      inputSchema: { ids: z.array(z.string()).min(1).max(5) },
      annotations: { readOnlyHint: true },
    },
    async ({ ids }) => text({ nodeTypes: ids.map((id) => catalog.detail(id) ?? { id, error: "UNKNOWN_NODE_TYPE" }) }),
  );

  server.registerTool(
    "get_trigger_payload",
    {
      description: "Example event payload of a trigger (JSON). Steps reference it as ${<triggerNodeId>.output.<path>}, e.g. ${node_1.output.data.email}.",
      inputSchema: { triggerId: z.string().describe("Trigger id from list_node_types, e.g. event_abandoned_cart_001") },
      annotations: { readOnlyHint: true },
    },
    async ({ triggerId }) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await wfcd.triggerExamplePayload(triggerId)) }] };
      } catch (e) {
        return text({ ok: false, errors: [{ code: "STORE_ERROR", message: String((e as Error).message), hint: "Check the trigger id." }] }, true);
      }
    },
  );

  server.registerTool(
    "list_connections",
    {
      description: "Connection ids the merchant already has for ONE piece (e.g. slack, gmail), as strings ({ id: \"20\", name }). Pass one as connectionId in configure_node / insert_node config.",
      inputSchema: { piece: z.string().describe("Piece name, e.g. slack, gmail, cashfree-payments (the part before the dot in a node type id)") },
      annotations: { readOnlyHint: true },
    },
    async ({ piece }) => {
      try {
        return text({ piece, connections: await wfcd.connectionsFor(piece) });
      } catch (e) {
        return text({ ok: false, errors: [{ code: "STORE_ERROR", message: String((e as Error).message), hint: "Check the piece name." }] }, true);
      }
    },
  );

  server.registerTool(
    "get_workflow",
    {
      description: `Compact tree view of a workflow (ids, kinds, names, branches, loops, ✓/✗ config status). Pass nodeIds for their full config. ${GUIDE}`,
      inputSchema: { workflowId: z.string(), nodeIds: z.array(z.string()).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ workflowId, nodeIds }) => {
      try {
        const wf = await load(store, workflowId);
        return text({ view: view(wf), ...(nodeIds?.length && { nodes: nodeDetails(wf, nodeIds) }) });
      } catch (e) {
        return storeFail(e);
      }
    },
  );

  server.registerTool(
    "validate_workflow",
    {
      description: "Validate a workflow: structural errors (block saving) and warnings (incomplete configuration).",
      inputSchema: { workflowId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ workflowId }) => {
      try {
        const wf = await load(store, workflowId);
        const v = validate(wf.dsl, catalog);
        return text({ valid: !v.errors.length, errors: v.errors, warnings: v.warnings });
      } catch (e) {
        return storeFail(e);
      }
    },
  );

  server.registerTool(
    "export_workflow",
    {
      description: "Export the complete saved workflowUiDsl, including nodes, edges and executionInfo, for reusable test fixtures. Does not modify or execute the workflow.",
      inputSchema: { workflowId: z.string() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ workflowId }) => {
      try {
        const wf = await load(store, workflowId);
        return text({ ok: true, workflowId: wf.id, displayName: wf.displayName, workflowUiDsl: wf.dsl });
      } catch (e) {
        return storeFail(e);
      }
    },
  );

  server.registerTool(
    "delete_workflow",
    {
      description: "Delete exactly one workflow belonging to the configured merchant. Use only for workflows the user authorized deleting, such as temporary test fixtures. Does not publish or execute workflows.",
      inputSchema: { workflowId: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ workflowId }) => {
      try {
        // Resolve through the same merchant-bound store before deleting; never accept a URL.
        const wf = await load(store, workflowId);
        await store.delete(wf.id);
        return text({ ok: true, workflowId: wf.id, deleted: true });
      } catch (e) {
        return storeFail(e);
      }
    },
  );

  server.registerTool(
    "create_workflow",
    {
      description: "Create a new, empty workflow (start → end) and return its id.",
      inputSchema: { name: z.string(), description: z.string().optional() },
    },
    async ({ name, description }) => {
      try {
        const wf = await store.create(name, description);
        return text({ ok: true, workflowId: wf.id, displayName: wf.displayName, view: view(wf) });
      } catch (e) {
        return storeFail(e);
      }
    },
  );

  // ── run one step ────────────────────────────────────────────────────────────
  server.registerTool(
    "run_node",
    {
      description:
        "Run ONE piece-action step (e.g. Shopify, Gmail, Slack) of a workflow saved in Relay on its own and return its output: the same node test as the builder's \"Test step\" button, using the step's saved config and connection. " +
        "It really calls the connected account, so a create/update/delete/send action takes effect: run those only when the user asked to. Each run counts as an agent run for the merchant. " +
        "Fill the step's ${...} references with `outputs`: sample output of earlier steps keyed by node id, e.g. a trigger's event payload { node_1: { query: \"necklace\" } } (see get_trigger_payload) or the `output` an earlier run_node returned. " +
        "`variables` fills ${workflow.variables.<name>}; `input` overrides config fields for this run only. Nothing is saved. Routers, prompts, triggers and other built-in steps cannot be run on their own.",
      inputSchema: {
        workflowId: z.string(),
        nodeId: z.string().describe("Id of a piece-action step, e.g. node_2 (see get_workflow)"),
        outputs: z.record(z.string(), z.any()).optional().describe("Sample output of earlier steps by node id, used to fill ${<nodeId>.output...} references"),
        variables: z.record(z.string(), z.any()).optional().describe("Values for ${workflow.variables.<name>} references"),
        input: z.record(z.string(), z.any()).optional().describe("Config fields to override for this run only (not saved)"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ workflowId, nodeId, outputs, variables, input }) => {
      const fail = (code: string, message: string, hint?: string, extra: Json = {}) => text({ ok: false, errors: [{ code, message, ...(hint && { hint }) }], ...extra }, true);
      if (!(store instanceof ApiStore)) {
        return fail("RUN_NEEDS_API_STORE", "run_node runs workflows saved in Relay, but this server keeps workflows in local files.", "Restart the server with RELAY_STORE=api.");
      }
      let saved: Awaited<ReturnType<WfcdClient["savedWorkflow"]>>;
      try {
        saved = await wfcd.savedWorkflow(workflowId);
      } catch (e) {
        return storeFail(e);
      }
      const node = saved.workflowUiDsl?.nodes?.find((n) => n.id === nodeId);
      if (!node) return fail("NODE_NOT_FOUND", `Workflow ${workflowId} has no step '${nodeId}'.`, "Use get_workflow for the step ids.");
      const ei = (node.executionInfo ?? {}) as { plugin?: { id?: string; version?: string }; actionName?: string; auth?: { connectionId?: number | string }; config?: Json };
      if (node.type !== NodeType.ACTION || !ei.plugin?.id || !ei.actionName) {
        return fail("NOT_RUNNABLE", `'${nodeId}' is a ${node.type} step; only piece-action steps can be run on their own.`, "Test routers, prompts and triggers with a whole-workflow test in the Relay builder.");
      }
      if (typeof saved.versionNumber !== "number") return fail("RUN_FAILED", `workflowsvc returned no versionNumber for workflow ${workflowId}.`);

      const { value, unresolved } = resolveReferences({ ...(ei.config ?? {}), ...(input ?? {}) }, { outputs, variables });
      if (unresolved.length) {
        const need = [...new Set(unresolved.map((r) => r.slice(2).split(/[.[]/)[0]))];
        return fail(
          "UNRESOLVED_REFERENCES",
          `No sample data for: ${unresolved.join(", ")}. Nothing was run.`,
          `Pass outputs for ${need.join(", ")} (e.g. outputs: { ${need[0]}: { ... } }). For a trigger use get_trigger_payload; for an earlier step, run it with run_node first and pass its output.`,
        );
      }
      const connectionId = ei.auth?.connectionId;
      const action = `${ei.plugin.id}.${ei.actionName}`;
      let res: TestActionResult;
      try {
        res = await wfcd.testAction(workflowId, nodeId, {
          nodeName: ei.plugin.id,
          actionName: ei.actionName,
          pieceVersion: ei.plugin.version ?? "",
          versionNumber: saved.versionNumber,
          ...(connectionId != null && connectionId !== "" && { auth: { mode: "connection" as const, connectionId: Number(connectionId) } }),
          input: value as Json,
        });
      } catch (e) {
        return fail("RUN_FAILED", String((e as Error)?.message ?? e), "Check the step's config and connection (the connection's token may have expired).", { action });
      }
      const d = res.data ?? {};
      const status = d.executionCallStatus ?? res.status ?? "UNKNOWN";
      const result = {
        workflowId,
        nodeId,
        action,
        status,
        executionId: d.executionId,
        durationMs: d.pluginResponse?.duration,
        output: d.pluginResponse?.output,
        ...(d.error != null && { error: d.error }),
        ...((d.message || res.message) && { message: d.message || res.message }),
      };
      if (status === "COMPLETED") return text({ ok: true, ...result, next: `To run a later step that reads this one, pass this output as outputs.${nodeId}.` });
      if (d.asyncTask) return text({ ok: true, ...result, note: "The step is still running (e.g. waiting for an approval); see the run in Relay." });
      return text({ ok: false, ...result, errors: [{ code: "RUN_FAILED", message: `The step ended with status ${status}.` }] }, true);
    },
  );

  // ── arm A: one atomic batch ─────────────────────────────────────────────────
  const opList = OP_NAMES.map((n) => `- ${n}: ${OP_DESCRIPTIONS[n]}`).join("\n");
  server.registerTool(
    "apply_operations",
    {
      description:
        `Apply an ordered list of workflow edits atomically: either all succeed and the workflow is saved, or nothing changes and errors are returned (with opIndex). ${GUIDE} ` +
        `Give an operation "as": "name" and refer to the node it creates as "$name" in later operations (also inside references: \${$name.output...}); extra nodes it creates are "$name.<key>" as listed in the result's created map (e.g. "$r.merge" after add_router, "$l.loopEnd" after add_loop); the created map also lists a router's branch ids ("$r.branches": ["branch-1", "default"]). Operations:\n${opList}`,
      inputSchema: {
        workflowId: z.string(),
        operations: z.array(FlatOperationSchema).min(1).describe("Ordered operations; each item sets `op` plus that operation's fields"),
        dryRun: z.boolean().optional().describe("Only check the operations; NOTHING is saved. Omit it (or false) to actually apply and save."),
      },
    },
    async ({ workflowId, operations, dryRun }) => mutate(workflowId, operations as Operation[], dryRun),
  );

  // ── arm B: one tool per operation ───────────────────────────────────────────
  for (const name of OP_NAMES) {
    server.registerTool(
      name,
      {
        description: `${OP_DESCRIPTIONS[name]} Saves immediately and returns the updated workflow view plus created ids. ${GUIDE}`,
        inputSchema: { workflowId: z.string(), ...OpShapes[name] },
      },
      async (args: Json) => {
        const { workflowId, ...rest } = args as { workflowId: string } & Json;
        const parsed = OperationSchema.safeParse({ op: name, ...rest });
        if (!parsed.success) return text({ ok: false, errors: [{ code: "INVALID_ARGS", message: parsed.error.message, hint: "Check the tool's input schema." }] }, true);
        return mutate(workflowId, [parsed.data]);
      },
    );
  }

  // ── baseline: today's raw PUT ───────────────────────────────────────────────
  server.registerTool(
    "put_workflow_dsl",
    {
      description:
        "Replace the workflow's full workflowUiDsl ({ version, metadata, nodes, edges }) with the given object. The DSL is saved exactly as provided. Use get_workflow with nodeIds to inspect existing nodes.",
      inputSchema: {
        workflowId: z.string(),
        workflowUiDsl: z
          .object({ nodes: z.array(z.object({ id: z.string() }).catchall(z.any())), edges: z.array(z.object({ id: z.string(), source: z.string(), target: z.string() }).catchall(z.any())) })
          .catchall(z.any()),
      },
    },
    async ({ workflowId, workflowUiDsl }) => {
      try {
        const res = await store.saveRaw(workflowId, workflowUiDsl as any);
        return text({ ok: true, response: res ?? null });
      } catch (e) {
        return storeFail(e);
      }
    },
  );
}

const DRAFTING_TOOLS = ["get_trigger_payload", "list_connections"];
export const ARM_TOOLS: Record<"A" | "B" | "baseline", string[]> = {
  A: ["get_workflow", "list_node_types", "get_node_type", ...DRAFTING_TOOLS, "validate_workflow", "apply_operations"],
  B: ["get_workflow", "list_node_types", "get_node_type", ...DRAFTING_TOOLS, "validate_workflow", ...OP_NAMES],
  baseline: ["get_workflow", "list_node_types", "get_node_type", ...DRAFTING_TOOLS, "put_workflow_dsl"],
};

export type { OpName };

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { buildApp } from "../src/server.js";
import { FileStore } from "../src/store/index.js";

let url: URL;
let close: () => void;
const store = new FileStore(mkdtempSync(join(tmpdir(), "relay-dsl-")));

beforeAll(async () => {
  const srv = buildApp(store, fixtureCatalog()).listen(0);
  await new Promise((r) => srv.once("listening", r));
  url = new URL(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`);
  close = () => srv.close();
});
afterAll(() => close());

async function client() {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(url));
  return c;
}
const call = async (name: string, args: Record<string, unknown>) => {
  const c = await client();
  const r: any = await c.callTool({ name, arguments: args });
  await c.close();
  return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
};

describe("MCP over Streamable HTTP", () => {
  it("exposes every arm's tools", async () => {
    const c = await client();
    const names = (await c.listTools()).tools.map((t) => t.name);
    await c.close();
    expect(names).toEqual(expect.arrayContaining(["get_workflow", "apply_operations", "insert_node", "add_loop", "put_workflow_dsl", "list_node_types", "get_node_type"]));
  });

  it("arm A and arm B edit the same workflow; names are saved exactly as given", async () => {
    const created = await call("create_workflow", { name: "refunds" });
    expect(created.body.displayName).toBe("refunds");
    const id = created.body.workflowId;

    const a = await call("apply_operations", {
      workflowId: id,
      operations: [
        { op: "set_trigger", nodeType: "event_refund_status_001" },
        { op: "add_router", anchor: { after: "node_1" }, as: "r", branches: [{ name: "Big", conditions: { match: "all", rules: [{ field: "${node_1.output.data.refund.refund_amount}", operator: "greater_than", value: 1000 }] } }, { name: "Else", isDefault: true }] },
      ],
    });
    expect(a.isError).toBe(false);
    expect(a.body.created.$r).toBe("node_2");

    const b = await call("insert_node", { workflowId: id, nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } }, config: { receiver: "ops@x.com", subject: "Big refund", body: "${node_1.output.data.refund.refund_amount}" } });
    expect(b.isError).toBe(false);
    expect(b.body.view).toContain("gmail.send_email");

    const bad = await call("add_loop", { workflowId: id, anchor: { after: "node_2" }, items: "${node_1.output.x}" });
    expect(bad.isError).toBe(true);
    expect(bad.body.errors[0].code).toBe("AMBIGUOUS_ANCHOR");

    const saved = await store.get(id);
    expect(saved.dsl.version).toBe(3);
    expect(saved.dsl.nodes.find((n) => n.id === "node_4")?.parentRouterId).toBe("node_2");

    const detail = await call("get_workflow", { workflowId: id, nodeIds: ["node_4"] });
    expect(detail.body.nodes[0].config).toMatchObject({ receiver: ["ops@x.com"], connectionId: null });
  });

  it("drafting fixes over the wire: branch ids, numeric connectionId, move_node, no code-node", async () => {
    const c = await client();
    const tools = (await c.listTools()).tools;
    await c.close();
    expect(tools.map((t) => t.name)).toContain("move_node");
    const cfg: any = tools.find((t) => t.name === "configure_node")!.inputSchema.properties!.config;
    expect(cfg.properties.connectionId).toBeDefined();

    const { body } = await call("create_workflow", { name: "drafting fixes" });
    const id = body.workflowId;
    const a = await call("apply_operations", {
      workflowId: id,
      operations: [
        { op: "set_trigger", nodeType: "event_payment_success_001" },
        { op: "add_router", anchor: { after: "node_1" }, as: "r" },
        { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, as: "g" },
      ],
    });
    expect(a.isError).toBe(false);
    expect(a.body.created["$r.branches"]).toEqual(["branch-1", "default"]);

    const conf = await call("configure_node", { workflowId: id, nodeId: "node_4", config: { connectionId: 20 } });
    expect(conf.isError).toBe(false);
    expect((await store.get(id)).dsl.nodes.find((n) => n.id === "node_4")?.executionInfo?.auth).toEqual({ connectionId: 20 });

    const mv = await call("move_node", { workflowId: id, nodeId: "node_4", anchor: { after: "node_3" } });
    expect(mv.isError).toBe(false);
    expect((await store.get(id)).dsl.nodes.find((n) => n.id === "node_4")?.parentRouterId).toBeUndefined();

    const refused = await call("insert_node", { workflowId: id, nodeType: "code-node", anchor: { after: "node_1" } });
    expect(refused.body.errors[0].code).toBe("UNSUPPORTED_NODE_TYPE");
  });

  it("baseline saves raw DSL without validation feedback", async () => {
    const { body } = await call("create_workflow", { name: "raw" });
    const r = await call("put_workflow_dsl", { workflowId: body.workflowId, workflowUiDsl: { nodes: [{ id: "x" }], edges: [] } });
    expect(r.isError).toBe(false);
    expect((await store.get(body.workflowId)).dsl.nodes).toEqual([{ id: "x" }]);
    const v = await call("validate_workflow", { workflowId: body.workflowId });
    expect(v.body.valid).toBe(false);
  });

  it("catalog tools are lightweight by default", async () => {
    const l = await call("list_node_types", { query: "gmail" });
    expect(l.body.nodeTypes[0]).toEqual({ id: "gmail.send_email", name: "Gmail: Send Email", kind: "piece_action", category: "action-in-app", summary: expect.any(String) });
    const d = await call("get_node_type", { ids: ["gmail.send_email"] });
    expect(d.body.nodeTypes[0].configSchema.required).toEqual(["receiver", "subject", "body"]);
  });
});

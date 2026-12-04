import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { parse } from "../src/dsl/graph.js";
import { DslNode, Workflow, WorkflowDsl, emptyDsl } from "../src/dsl/types.js";
import { applyOperations, withVersionBump } from "../src/engine.js";
import { normalize } from "../src/layout/normalize.js";
import { OP_DESCRIPTIONS, OpShapes, Operation, OperationSchema } from "../src/ops/schemas.js";
import { ApiStore } from "../src/store/apiStore.js";
import { FileStore } from "../src/store/fileStore.js";
import { validate } from "../src/validate/validate.js";
import { createWfcdClient } from "../src/wfcd.js";

// Fixes from the drafting session that built Code → FOR_EACH → router → Wait → status → Set Variable → router.
const catalog = fixtureCatalog();
const T: Operation = { op: "set_trigger", nodeType: "event_payment_success_001" };
const run = (dsl: WorkflowDsl, ops: Operation[]) => applyOperations(dsl, ops, catalog);
const ok = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = run(dsl, ops);
  if (!r.ok) throw new Error(JSON.stringify(r.errors, null, 2));
  expect(validate(r.dsl, catalog).errors).toEqual([]);
  return r;
};
const fail = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = run(dsl, ops);
  if (r.ok) throw new Error("expected failure");
  return r.errors;
};
const node = (dsl: WorkflowDsl, id: string) => dsl.nodes.find((n) => n.id === id)!;
const mainLine = (dsl: WorkflowDsl) => parse(dsl).root.items.map((i) => i.id);
const branchIds = (dsl: WorkflowDsl, blockId: string, branchId: string) => {
  const walk = (items: ReturnType<typeof parse>["root"]["items"]): string[] | undefined => {
    for (const it of items) {
      if (it.kind !== "block") continue;
      if (it.id === blockId) return it.branches.find((b) => b.branchId === branchId)!.seq.items.map((i) => i.id);
      for (const b of it.branches) {
        const f = walk(b.seq.items);
        if (f) return f;
      }
    }
    return undefined;
  };
  return walk(parse(dsl).root.items);
};
/** Layout is derived by normalize(): no two nodes share a position and re-normalizing changes nothing. */
const expectLaidOut = (dsl: WorkflowDsl) => {
  const spots = dsl.nodes.map((n) => `${n.position.x},${n.position.y}`);
  expect(new Set(spots).size).toBe(spots.length);
  expect(normalize(dsl).dsl.nodes.map((n) => [n.id, n.position])).toEqual(dsl.nodes.map((n) => [n.id, n.position]));
};

afterEach(() => vi.unstubAllGlobals());

describe("fix 1: workflow names are saved exactly as given (no prefix)", () => {
  const wf = (displayName: string, dsl: WorkflowDsl): Workflow => ({ id: "1", displayName, description: "", dsl });

  it("FileStore.create keeps the name", async () => {
    const store = new FileStore(mkdtempSync(join(tmpdir(), "relay-dsl-")));
    expect((await store.create("MCP fix check")).displayName).toBe("MCP fix check");
  });

  it("a rename through set_workflow_metadata is saved verbatim", () => {
    const base = wf("refunds", emptyDsl("refunds"));
    const r = ok(base.dsl, [{ op: "set_workflow_metadata", name: "Refund alerts" }]);
    const next = withVersionBump(base, r.dsl);
    expect(next.displayName).toBe("Refund alerts");
    expect(next.dsl.metadata?.displayName).toBe("Refund alerts");
  });

  it("an existing prefixed name is kept, never stripped", () => {
    const base = wf("MCP_POC_CREATER_old", emptyDsl("MCP_POC_CREATER_old"));
    const next = withVersionBump(base, ok(base.dsl, [T]).dsl);
    expect(next.displayName).toBe("MCP_POC_CREATER_old");
  });

  it("an edit that does not rename keeps the stored name even if the DSL metadata is stale", () => {
    const base = wf("Renamed in UI", emptyDsl("Old name"));
    const next = withVersionBump(base, ok(base.dsl, [T]).dsl);
    expect(next.displayName).toBe("Renamed in UI");
    expect(next.dsl.metadata?.displayName).toBe("Renamed in UI");
  });

  it("ApiStore creates with the exact name and only renames on a real change", async () => {
    let current = "MCP fix check";
    const calls: { method: string; path: string; body?: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      const path = new URL(url).pathname.replace("/workflowsvc/wfcd/v1/workflows", "");
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method, path, body });
      const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
      if (init.method === "POST" && path === "") return json({ id: 7, versionNumber: 1 });
      if (init.method === "POST" && path === "/7/name") {
        current = body.displayName;
        return json({});
      }
      if (init.method === "PUT") return json({ versionNumber: 2 });
      return json({ id: 7, displayName: current, versionNumber: 2, workflowUiDsl: emptyDsl(current) });
    });
    const store = new ApiStore({ baseUrl: "http://x/workflowsvc", merchantId: "1", userId: "1" });
    const created = await store.create("MCP fix check");
    expect(created.displayName).toBe("MCP fix check");
    expect(calls.find((c) => c.method === "POST" && c.path === "")!.body.displayName).toBe("MCP fix check");

    await store.save(withVersionBump(await store.get("7"), ok(created.dsl, [T]).dsl));
    expect(calls.some((c) => c.path === "/7/name")).toBe(false);

    const loaded = await store.get("7");
    await store.save(withVersionBump(loaded, ok(loaded.dsl, [{ op: "set_workflow_metadata", name: "MCP fix check 2" }]).dsl));
    expect(calls.filter((c) => c.path === "/7/name").map((c) => c.body.displayName)).toEqual(["MCP fix check 2"]);
  });
});

describe("fix 2: code steps use the ap-executor code.run_code action", () => {
  const RUN = "export async function code(inputs) {\n  return { paise: inputs.amount * 100 };\n}";

  it("the built-in canvas code node is no longer offered", () => {
    expect(catalog.resolve("code-node")).toBeUndefined();
    expect(catalog.list({ kind: "builtin" }).map((e) => e.id)).not.toContain("code-node");
    expect(catalog.list({ query: "code" }).map((e) => e.id)).toContain("code.run_code");
  });

  it("insert_node with nodeType code-node is refused with a pointer to code.run_code", () => {
    const e = fail(emptyDsl("t"), [T, { op: "insert_node", nodeType: "code-node", anchor: { after: "node_1" }, config: { code: "export const code = (i) => i;" } }]);
    expect(e[0].code).toBe("UNSUPPORTED_NODE_TYPE");
    expect(e[0].message + e[0].hint).toContain("code.run_code");
  });

  it("code.run_code is built as a piece action with code + inputs", () => {
    const r = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, as: "c", config: { code: RUN, inputs: { amount: "${node_1.output.data.order.order_amount}" } } }]);
    const n = node(r.dsl, r.created.$c as string);
    expect(n.type).toBe("action.node");
    expect(n.executionInfo).toMatchObject({ actionName: "run_code", plugin: { id: "code" }, config: { code: RUN, inputs: { amount: "${node_1.output.data.order.order_amount}" } } });
    expect(validate(r.dsl, catalog).warnings.filter((w) => w.code === "MISSING_CONNECTION")).toEqual([]);
  });

  it("a JS template literal in run_code code is flagged with a concatenation hint", () => {
    // workflowsvc and Conductor both interpolate every ${...} in a piece's string inputs, code included.
    const e = fail(emptyDsl("t"), [T, { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, config: { code: "export async function code(inputs) { return `Hi ${inputs.name}`; }" } }]);
    expect(e[0].code).toBe("BAD_REFERENCE");
    expect(e[0].hint).toContain("concatenation");
    ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, config: { code: "export async function code(inputs) { return \"Hi \" + inputs.name; }" } }]);
  });

  it("get_node_type tells drafters the run_code contract", () => {
    const d = catalog.detail("code.run_code")!;
    const text = JSON.stringify(d);
    expect(text).toContain("async function code(inputs)");
    expect(text).toMatch(/5000 ms|5 s/);
    expect(text).toMatch(/256 KB/);
    expect(text).toMatch(/output/i);
    expect(text).toMatch(/network/i);
    expect(text).toMatch(/timers/i);
    expect(text).toMatch(/environment/i);
    expect(d.outputs).toContain("${<thisNodeId>.output.");
    expect(d.example).toMatchObject({ code: expect.stringContaining("async function code(inputs)"), inputs: expect.any(Object) });
  });

  it("descriptions no longer advertise code-node", () => {
    expect(JSON.stringify(OP_DESCRIPTIONS)).not.toContain("code-node");
    expect((OpShapes.insert_node.nodeType as any).description).not.toContain("code-node");
    const e = fail(ok(emptyDsl("t"), [T, { op: "add_loop", anchor: { after: "node_1" }, items: "${node_1.output.data.items}" }]).dsl, [{ op: "add_loop", anchor: { inBlock: { blockId: "node_2" } }, items: "${node_1.output.x}" }]);
    expect(e[0].hint).toContain("code.run_code");
    expect(e[0].hint).not.toContain("code-node");
  });

  it("an existing canvas code node still loads, validates, configures and stays editable", () => {
    const d = structuredClone(ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" } }]).dsl);
    const legacy: DslNode = {
      id: "node_2",
      type: "js_code",
      position: { x: 0, y: 0 },
      data: { id: "code-node", name: "Code", displayName: "Code", description: "Write and execute custom JavaScript", type: "js_code", category: "utils", icon: "", version: 1, properties: [], parameters: {} },
      executionInfo: { config: { sourceCode: { code: "export const code = (input) => input;" }, arguments: {} } },
    };
    d.nodes = d.nodes.map((n) => (n.id === "node_2" ? legacy : n));
    const loaded = normalize(d).dsl;
    expect(validate(loaded, catalog).errors).toEqual([]);
    const r = ok(loaded, [
      { op: "configure_node", nodeId: "node_2", config: { code: "export const code = (input) => ({ n: input.n });", arguments: { n: "${node_1.output.data.order.order_amount}" } } },
      { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_2" } },
    ]);
    expect(node(r.dsl, "node_2").executionInfo?.config).toEqual({ sourceCode: { code: "export const code = (input) => ({ n: input.n });" }, arguments: { n: "${node_1.output.data.order.order_amount}" } });
    expect(mainLine(r.dsl)).toEqual(["node_1", "node_2", "node_3"]);
  });
});

describe("fix 3: router branch ids are returned", () => {
  it("add_router reports its branch ids so one batch can fill them", () => {
    const r = ok(emptyDsl("t"), [
      T,
      {
        op: "add_router",
        anchor: { after: "node_1" },
        as: "r",
        branches: [
          { name: "Paid", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_status}", operator: "equals", value: "PAID" }] } },
          { name: "Failed", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_status}", operator: "equals", value: "FAILED" }] } },
          { name: "Otherwise", isDefault: true },
        ],
      },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "branch-2" } } },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "default" } } },
    ]);
    expect(r.created).toMatchObject({ $r: "node_2", "$r.merge": "node_3", "$r.branches": ["branch-1", "branch-2", "default"] });
    expect(branchIds(r.dsl, "node_2", "branch-2")).toEqual(["node_5"]);
  });

  it("a single add_router call reports branches too", () => {
    const r = ok(ok(emptyDsl("t"), [T]).dsl, [{ op: "add_router", anchor: { after: "node_1" } }]);
    expect(r.created).toEqual({ router: "node_2", merge: "node_3", branches: ["branch-1", "default"] });
  });

  it("add_branch reports the new branch id, usable as $alias in the same batch", () => {
    const r = ok(emptyDsl("t"), [
      T,
      { op: "add_router", anchor: { after: "node_1" }, as: "r" },
      { op: "add_branch", routerId: "$r", name: "Extra", as: "b", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "greater_than", value: "5" }] } },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "$b" } } },
    ]);
    // Upstream numbering: a new branch is branch-<count+1> (here branch-3), inserted before the default.
    expect(r.created).toMatchObject({ $b: "branch-3", "$b.branches": ["branch-1", "branch-3", "default"] });
    expect(branchIds(r.dsl, "node_2", "branch-3")).toEqual(["node_4"]);
  });

  it("operation descriptions document the branch ids", () => {
    expect(OP_DESCRIPTIONS.add_router).toContain("branch-1");
    expect(OP_DESCRIPTIONS.add_router).toContain("default");
    expect(OP_DESCRIPTIONS.add_branch).toContain("branch");
  });
});

describe("fix 4: connection ids are strings, numbers are accepted", () => {
  it("list_connections returns string ids", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ items: [{ credentialId: 20, displayName: "Sarvam AI - Connection2", nodeName: "sarvam", status: 1 }], totalPages: 1 }), { status: 200 }));
    const c = createWfcdClient({ baseUrl: "http://x", merchantId: 1, userId: 1 });
    expect(await c.connectionsFor("sarvam")).toEqual([{ id: "20", name: "Sarvam AI - Connection2" }]);
  });

  it("a numeric connectionId passes input validation and is saved like the canvas does (a number)", () => {
    const op = { op: "configure_node", nodeId: "node_2", config: { connectionId: 20 } };
    expect(OperationSchema.safeParse(op).success).toBe(true);
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_1" } }]).dsl;
    const asNumber = ok(d, [op as Operation]).dsl;
    const asString = ok(d, [{ op: "configure_node", nodeId: "node_2", config: { connectionId: "20" } }]).dsl;
    expect(node(asNumber, "node_2").executionInfo).toMatchObject({ auth: { connectionId: 20 }, config: { connection: 20 } });
    expect(node(asNumber, "node_2").executionInfo).toEqual(node(asString, "node_2").executionInfo);
  });
});

describe("fix 5: move_node", () => {
  const build = () =>
    ok(emptyDsl("t"), [
      T,
      { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" }, as: "w" },
      { op: "add_router", anchor: { after: "$w" }, as: "r" },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, as: "g", name: "Mail ops", config: { receiver: "a@b.c", subject: "s", body: "b", connectionId: "20" } },
      { op: "add_loop", anchor: { after: "$r.merge" }, items: "${node_1.output.data.items}", as: "l" },
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$l" } }, as: "s", config: { userId: "${$l.output.item.id}", text: "hi" } },
      { op: "insert_node", nodeType: "set-variable-node", anchor: { after: "$l.loopEnd" }, as: "v", config: { variables: { x: "1" } } },
    ]);
  // node_1 trigger, node_2 wait, node_3 router, node_4 merge, node_5 gmail, node_6 loop, node_7 loop_end, node_8 slack, node_9 set-variable
  const moved = (dsl: WorkflowDsl, ops: Operation[]) => {
    const r = ok(dsl, ops);
    expectLaidOut(r.dsl);
    return r;
  };

  it("moves a step within the main path, keeping its id, name, config and connection", () => {
    const { dsl } = build();
    const before = node(dsl, "node_5");
    const r = moved(dsl, [{ op: "move_node", nodeId: "node_9", anchor: { after: "node_1" } }]);
    expect(mainLine(r.dsl)).toEqual(["node_1", "node_9", "node_2", "node_3", "node_6"]);
    expect(r.created).toEqual({ node: "node_9" });
    const r2 = moved(dsl, [{ op: "move_node", nodeId: "node_5", anchor: { before: "end" } }]);
    const after = node(r2.dsl, "node_5");
    expect(after.data).toEqual(before.data);
    expect(after.executionInfo).toEqual(before.executionInfo);
    expect(after.parentRouterId).toBeUndefined();
    expect(mainLine(r2.dsl).at(-1)).toBe("node_5");
  });

  it("moves a step into and out of a router branch", () => {
    const { dsl } = build();
    const into = moved(dsl, [{ op: "move_node", nodeId: "node_2", anchor: { inBlock: { blockId: "node_3", branchId: "default" } } }]).dsl;
    expect(branchIds(into, "node_3", "default")).toEqual(["node_2"]);
    expect(node(into, "node_2")).toMatchObject({ parentRouterId: "node_3", parentBranchId: "default", parentBranchNodeType: "router" });
    expect(mainLine(into).slice(0, 2)).toEqual(["node_1", "node_3"]);
    const out = moved(into, [{ op: "move_node", nodeId: "node_5", anchor: { after: "node_4" } }]).dsl;
    expect(branchIds(out, "node_3", "branch-1")).toEqual([]);
    expect(mainLine(out)).toEqual(["node_1", "node_3", "node_5", "node_6", "node_9"]);
    expect(node(out, "node_5").parentRouterId).toBeUndefined();
  });

  it("moves a step into and out of a loop body (children follow)", () => {
    const { dsl } = build();
    const into = moved(dsl, [{ op: "move_node", nodeId: "node_9", anchor: { inBlock: { blockId: "node_6" }, at: "start" } }]).dsl;
    expect(node(into, "node_6").executionInfo?.children).toEqual(["node_9", "node_8"]);
    const out = moved(into, [{ op: "move_node", nodeId: "node_9", anchor: { before: "end" } }]).dsl;
    expect(node(out, "node_6").executionInfo?.children).toEqual(["node_8"]);
    expect(node(out, "node_9").parentRouterId).toBeUndefined();
  });

  it("moves a whole router or loop block with its body", () => {
    const { dsl } = build();
    const r = moved(dsl, [{ op: "move_node", nodeId: "node_3", anchor: { before: "end" } }]).dsl;
    expect(mainLine(r)).toEqual(["node_1", "node_2", "node_6", "node_9", "node_3"]);
    expect(branchIds(r, "node_3", "branch-1")).toEqual(["node_5"]);
    const l = moved(dsl, [{ op: "move_node", nodeId: "node_6", anchor: { inBlock: { blockId: "node_3", branchId: "default" } } }]).dsl;
    expect(branchIds(l, "node_3", "default")).toEqual(["node_6"]);
    expect(branchIds(l, "node_6", "body")).toEqual(["node_8"]);
  });

  it("an approval step moves together with its Approval Router; the router alone cannot move", () => {
    const { dsl } = ok(build().dsl, [{ op: "insert_node", nodeType: "slack.request_approval_direct_message", anchor: { before: "end" }, config: { userId: "U1", text: "ok?" } }]);
    // node_10 approval step, node_11 Approval Router, node_12 its merge
    const e = fail(dsl, [{ op: "move_node", nodeId: "node_11", anchor: { after: "node_1" } }]);
    expect(e[0]).toMatchObject({ code: "UNMOVABLE_NODE" });
    expect(e[0].hint).toContain("node_10");
    const r = moved(dsl, [{ op: "move_node", nodeId: "node_10", anchor: { after: "node_1" } }]).dsl;
    expect(mainLine(r).slice(0, 3)).toEqual(["node_1", "node_10", "node_11"]);
  });

  it("refuses structural nodes and moves into the node itself", () => {
    const { dsl } = build();
    const code = (ops: Operation[]) => fail(dsl, ops)[0].code;
    expect(code([{ op: "move_node", nodeId: "node_1", anchor: { before: "end" } }])).toBe("UNMOVABLE_NODE");
    expect(code([{ op: "move_node", nodeId: "end", anchor: { after: "node_1" } }])).toBe("UNMOVABLE_NODE");
    expect(code([{ op: "move_node", nodeId: "node_4", anchor: { after: "node_1" } }])).toBe("UNMOVABLE_NODE");
    expect(code([{ op: "move_node", nodeId: "node_7", anchor: { after: "node_1" } }])).toBe("UNMOVABLE_NODE");
    expect(code([{ op: "move_node", nodeId: "node_2", anchor: { after: "node_2" } }])).toBe("MOVE_INTO_ITSELF");
    expect(code([{ op: "move_node", nodeId: "node_3", anchor: { inBlock: { blockId: "node_3", branchId: "default" } } }])).toBe("MOVE_INTO_ITSELF");
    expect(code([{ op: "move_node", nodeId: "node_3", anchor: { after: "node_5" } }])).toBe("MOVE_INTO_ITSELF");
    expect(code([{ op: "move_node", nodeId: "node_99", anchor: { after: "node_1" } }])).toBe("UNKNOWN_NODE");
  });

  it("refuses moves that would nest a loop", () => {
    const { dsl } = build();
    expect(fail(dsl, [{ op: "move_node", nodeId: "node_6", anchor: { after: "node_8" } }])[0].code).toBe("MOVE_INTO_ITSELF");
    const twoLoops = ok(dsl, [{ op: "add_loop", anchor: { before: "end" }, items: "${node_1.output.data.items}" }]).dsl; // node_10, node_11
    expect(fail(twoLoops, [{ op: "move_node", nodeId: "node_10", anchor: { inBlock: { blockId: "node_6" } } }])[0].code).toBe("NESTED_LOOP");
    const loopInRouter = moved(twoLoops, [{ op: "move_node", nodeId: "node_10", anchor: { inBlock: { blockId: "node_3", branchId: "default" } } }]).dsl;
    expect(fail(loopInRouter, [{ op: "move_node", nodeId: "node_3", anchor: { inBlock: { blockId: "node_6" } } }])[0].code).toBe("NESTED_LOOP");
  });

  it("refuses a branch end and a data fetcher", () => {
    const ended = ok(build().dsl, [{ op: "end_branch", routerId: "node_3", branchId: "default" }]).dsl;
    const end = ended.nodes.find((n) => n.id.startsWith("end-"))!.id;
    expect(fail(ended, [{ op: "move_node", nodeId: end, anchor: { before: "end" } }])[0].code).toBe("UNMOVABLE_NODE");
    const sched = ok(emptyDsl("t"), [{ op: "set_trigger", nodeType: "event_scheduled_simple_001", config: { triggerInterval: "Days", intervalValue: 1 } }, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_2" } }]).dsl;
    expect(fail(sched, [{ op: "move_node", nodeId: "node_2", anchor: { before: "end" } }])[0].code).toBe("UNMOVABLE_NODE");
  });

  it("references that would point to a later step are rejected, and a batch can fix them up", () => {
    const { dsl } = build();
    // node_8 reads the loop item: moving it out of the loop breaks that.
    expect(fail(dsl, [{ op: "move_node", nodeId: "node_8", anchor: { before: "end" } }])[0].code).toBe("BAD_REFERENCE");
    const withRef = ok(dsl, [{ op: "configure_node", nodeId: "node_9", config: { variables: { x: "${node_2.output.ok}" } } }]).dsl;
    const e = fail(withRef, [{ op: "move_node", nodeId: "node_9", anchor: { after: "node_1" } }]);
    expect(e[0]).toMatchObject({ code: "BAD_REFERENCE", nodeId: "node_9" });
    moved(withRef, [
      { op: "move_node", nodeId: "node_9", anchor: { after: "node_1" } },
      { op: "move_node", nodeId: "node_2", anchor: { after: "node_1" } },
    ]);
  });

  it("works through apply_operations aliases", () => {
    const r = moved(ok(emptyDsl("t"), [T]).dsl, [
      { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" }, as: "a" },
      { op: "add_router", anchor: { after: "$a" }, as: "r" },
      { op: "move_node", nodeId: "$a", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, as: "m" },
    ]);
    expect(r.created).toMatchObject({ $a: "node_2", $m: "node_2" });
    expect(branchIds(r.dsl, "node_3", "branch-1")).toEqual(["node_2"]);
  });
});

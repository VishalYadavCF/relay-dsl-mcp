import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { parse } from "../src/dsl/graph.js";
import { WorkflowDsl, emptyDsl } from "../src/dsl/types.js";
import { applyOperations } from "../src/engine.js";
import { Operation } from "../src/ops/schemas.js";
import { validate } from "../src/validate/validate.js";

const catalog = fixtureCatalog();
const ok = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = applyOperations(dsl, ops, catalog);
  if (!r.ok) throw new Error(JSON.stringify(r.errors, null, 2));
  expect(validate(r.dsl, catalog).errors).toEqual([]);
  return r;
};
const fail = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = applyOperations(dsl, ops, catalog);
  if (r.ok) throw new Error("expected failure");
  return r.errors;
};
const node = (dsl: WorkflowDsl, id: string) => dsl.nodes.find((n) => n.id === id)!;
const next = (dsl: WorkflowDsl, id: string) => dsl.edges.filter((e) => e.source === id).map((e) => e.target);
const TRIGGER: Operation = { op: "set_trigger", nodeType: "event_payment_success_001" };

describe("linear building", () => {
  it("replaces start with the trigger and inserts steps in order", () => {
    const r = ok(emptyDsl("t"), [
      TRIGGER,
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_1" }, config: { receiver: "a@b.c", subject: "s", body: "${node_1.output.data.order.order_id}", connectionId: "c1" } },
      { op: "insert_node", nodeType: "code.run_code", anchor: { before: "node_2" }, config: { code: "export async function code(inputs) { return inputs; }" } },
    ]);
    const d = r.dsl;
    expect(d.nodes.find((n) => n.id === "start")).toBeUndefined();
    expect(next(d, "node_1")).toEqual(["node_3"]);
    expect(next(d, "node_3")).toEqual(["node_2"]);
    expect(next(d, "node_2")).toEqual(["end"]);
    const gmail = node(d, "node_2");
    expect(gmail.executionInfo).toMatchObject({ actionName: "send_email", plugin: { id: "gmail" }, auth: { connectionId: "c1" }, config: { receiver: ["a@b.c"] } });
    expect(gmail.data.parameters?._meta).toMatchObject({ pieceName: "gmail", actionName: "send_email" });
    expect(node(d, "node_3").executionInfo).toMatchObject({ actionName: "run_code", plugin: { id: "code" }, config: { code: expect.stringContaining("async function code") } });
    expect(d.edges.every((e) => Object.keys(e).every((k) => ["id", "source", "target", "sourceHandle", "targetHandle"].includes(k)))).toBe(true);
  });

  it("rejects unknown node types and wrong operations", () => {
    expect(fail(emptyDsl("t"), [{ op: "insert_node", nodeType: "nope", anchor: { after: "start" } }])[0].code).toBe("UNKNOWN_NODE_TYPE");
    expect(fail(emptyDsl("t"), [{ op: "insert_node", nodeType: "router", anchor: { after: "start" } }])[0].code).toBe("WRONG_OPERATION");
    expect(fail(emptyDsl("t"), [{ op: "insert_node", nodeType: "event_scheduled_simple_001", anchor: { after: "start" } }])[0].code).toBe("WRONG_OPERATION");
  });

  it("blocks network APIs in code steps", () => {
    const e = fail(emptyDsl("t"), [TRIGGER, { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, config: { code: "export async function code() { return fetch('x'); }" } }]);
    expect(e[0].code).toBe("BLOCKED_CODE_PATTERN");
  });
});

describe("routers", () => {
  const base = () =>
    ok(emptyDsl("t"), [
      TRIGGER,
      {
        op: "add_router",
        anchor: { after: "node_1" },
        branches: [
          { name: "High", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "greater_than", value: 1000 }] } },
          { name: "Other", isDefault: true },
        ],
      },
    ]).dsl;

  it("creates router + merge + one edge per branch", () => {
    const d = base();
    expect(node(d, "node_2").type).toBe("router");
    expect(node(d, "node_3")).toMatchObject({ type: "merge", _ownerRouterId: "node_2" });
    const handles = d.edges.filter((e) => e.source === "node_2").map((e) => e.sourceHandle);
    expect(handles).toEqual(["node_2-output-branch-1", "node_2-output-default"]);
    expect(next(d, "node_3")).toEqual(["end"]);
  });

  it("'after router' is ambiguous; inBlock stamps parents; after merge continues the main line", () => {
    const d = base();
    expect(fail(d, [{ op: "insert_node", nodeType: "wait-node", anchor: { after: "node_2" } }])[0].code).toBe("AMBIGUOUS_ANCHOR");
    const r = ok(d, [
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_3" } },
    ]).dsl;
    expect(node(r, "node_4")).toMatchObject({ parentRouterId: "node_2", parentBranchId: "branch-1", parentBranchNodeType: "router" });
    expect(node(r, "node_5").parentRouterId).toBeUndefined();
    expect(next(r, "node_3")).toEqual(["node_5"]);
    expect(node(r, "node_5").data.name).toBe("Wait 1");
  });

  it("add/rename/remove branches and rejects duplicate conditions", () => {
    let d = base();
    d = ok(d, [{ op: "add_branch", routerId: "node_2", name: "Mid", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "greater_than", value: 500 }] } }]).dsl;
    expect(d.edges.some((e) => e.sourceHandle === "node_2-output-branch-3" && e.target === "node_3")).toBe(true);
    d = ok(d, [{ op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "node_2", branchId: "branch-3" } } }]).dsl;
    d = ok(d, [{ op: "rename_branch", routerId: "node_2", branchId: "branch-3", name: "Medium" }, { op: "remove_branch", routerId: "node_2", branchId: "branch-3" }]).dsl;
    expect(d.nodes.find((n) => n.id === "node_4")).toBeUndefined();
    expect(node(d, "node_2").executionInfo?.branches.map((b: any) => b.id)).toEqual(["branch-1", "default"]);
    const dup = fail(d, [{ op: "set_branch_conditions", routerId: "node_2", branchId: "default", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "greater_than", value: 1000 }] } }]);
    expect(dup[0].code).toBe("DUPLICATE_CONDITIONS");
  });

  it("end_branch: refuses non-empty without discardNodes and refuses ending every branch", () => {
    let d = ok(base(), [{ op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } } }]).dsl;
    expect(fail(d, [{ op: "end_branch", routerId: "node_2", branchId: "branch-1" }])[0].code).toBe("BRANCH_NOT_EMPTY");
    d = ok(d, [{ op: "end_branch", routerId: "node_2", branchId: "branch-1", discardNodes: true }]).dsl;
    const end = d.nodes.find((n) => n.id.startsWith("end-"))!;
    expect(end).toMatchObject({ type: "end", _mergeNodeId: "node_3", parentRouterId: "node_2", parentBranchId: "branch-1" });
    expect(fail(d, [{ op: "end_branch", routerId: "node_2", branchId: "default" }])[0].code).toBe("LAST_CONTINUING_BRANCH");
    d = ok(d, [{ op: "delete_node", nodeId: end.id }]).dsl;
    expect(d.edges.some((e) => e.sourceHandle === "node_2-output-branch-1" && e.target === "node_3")).toBe(true);
  });

  it("deleting a router removes its whole block, nested blocks included, and reconnects", () => {
    let d = ok(base(), [{ op: "add_router", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } } }]).dsl;
    d = ok(d, [{ op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "node_4", branchId: "branch-1" } } }]).dsl;
    expect(d.nodes).toHaveLength(7);
    d = ok(d, [{ op: "delete_node", nodeId: "node_2" }]).dsl;
    expect(d.nodes.map((n) => n.id).sort()).toEqual(["end", "node_1"]);
    expect(next(d, "node_1")).toEqual(["end"]);
  });

  it("cleans references to deleted nodes, pruning emptied conditions", () => {
    let d = ok(emptyDsl("t"), [TRIGGER, { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, as: "c" }]).dsl;
    d = ok(d, [{ op: "add_router", anchor: { after: "node_2" }, branches: [{ name: "A", conditions: { match: "all", rules: [{ field: "${node_2.output.x}", operator: "equals", value: 1 }] } }, { name: "B", isDefault: true }] }]).dsl;
    d = ok(d, [{ op: "delete_node", nodeId: "node_2" }]).dsl;
    const router = d.nodes.find((n) => n.type === "router")!;
    expect(router.executionInfo?.conditions).toEqual({});
  });
});

describe("approval", () => {
  it("adds and cascades the Approval Router", () => {
    let d = ok(emptyDsl("t"), [TRIGGER, { op: "insert_node", nodeType: "slack.request_approval_direct_message", anchor: { after: "node_1" } }]).dsl;
    const router = node(d, "node_3");
    expect(router.data.name).toBe("Approval Router");
    expect(JSON.stringify(router.executionInfo?.conditions)).toContain("${node_2.output.response.body.decision}");
    expect(node(d, "node_4")).toMatchObject({ type: "merge", _ownerRouterId: "node_3" });
    d = ok(d, [{ op: "delete_node", nodeId: "node_2" }]).dsl;
    expect(d.nodes.map((n) => n.id).sort()).toEqual(["end", "node_1"]);
  });
});

describe("schedule trigger", () => {
  it("adds a Data Fetcher and removes it when switching away", () => {
    let d = ok(emptyDsl("t"), [{ op: "set_trigger", nodeType: "event_scheduled_simple_001", config: { triggerInterval: "Days", intervalValue: 1, triggerAtHour: 9 } }]).dsl;
    expect(node(d, "node_2").type).toBe("data_fetcher.node");
    expect(node(d, "node_1").data.parameters?.eventData?.simple_schedule?.scheduleConfig).toEqual({ triggerInterval: "Days", intervalValue: 1, triggerAtHour: 9 });
    d = ok(d, [{ op: "insert_node", nodeType: "wait-node", anchor: { after: "node_2" } }, TRIGGER]).dsl;
    expect(d.nodes.some((n) => n.type === "data_fetcher.node")).toBe(false);
    expect(next(d, "node_1")).toEqual(["node_3"]);
    expect(node(d, "node_1").data.id).toBe("event_payment_success_001");
  });
});

describe("loops", () => {
  const withLoop = () =>
    ok(emptyDsl("t"), [TRIGGER, { op: "add_loop", anchor: { after: "node_1" }, items: "${node_1.output.data.items}", as: "loop" }, { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$loop" } } }]).dsl;

  it("creates loop + loop_end + body and maintains children", () => {
    const d = withLoop();
    expect(node(d, "node_2")).toMatchObject({ type: "loop", executionInfo: { loopType: "FOR_EACH", items: "${node_1.output.data.items}", children: ["node_4"] } });
    expect(node(d, "node_3")).toMatchObject({ type: "loop_end", _ownerLoopId: "node_2" });
    expect(node(d, "node_4")).toMatchObject({ parentRouterId: "node_2", parentBranchId: "body", parentBranchNodeType: "loop" });
  });

  it("stamps a nested router's merge with the loop context and lists it in children", () => {
    const d = ok(withLoop(), [{ op: "add_router", anchor: { after: "node_4" } }]).dsl;
    expect(node(d, "node_6")).toMatchObject({ type: "merge", parentRouterId: "node_2", parentBranchNodeType: "loop" });
    expect(node(d, "node_2").executionInfo?.children).toEqual(["node_4", "node_5", "node_6"]);
  });

  it("forbids loops at any depth inside a loop", () => {
    expect(fail(withLoop(), [{ op: "add_loop", anchor: { after: "node_4" }, items: "${node_1.output.x}" }])[0].code).toBe("NESTED_LOOP");
    const d = ok(withLoop(), [{ op: "add_router", anchor: { after: "node_4" } }]).dsl;
    expect(fail(d, [{ op: "add_loop", anchor: { inBlock: { blockId: "node_5", branchId: "branch-1" } }, items: "${node_1.output.x}" }])[0].code).toBe("NESTED_LOOP");
  });

  it("loop item references are only valid inside the body", () => {
    const d = withLoop();
    ok(d, [{ op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_4" }, config: { receiver: "${node_2.output.item.email}" } }]);
    const e = fail(d, [{ op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_3" }, config: { receiver: "${node_2.output.item.email}" } }]);
    expect(e[0].code).toBe("BAD_REFERENCE");
  });
});

describe("references & variables", () => {
  it("validates upstream refs and workflow variables", () => {
    const d = ok(emptyDsl("t"), [
      TRIGGER,
      { op: "insert_node", nodeType: "set-variable-node", anchor: { after: "node_1" }, config: { variables: { email: "${node_1.output.data.customer_details.customer_email}" } } },
      { op: "insert_node", nodeType: "prompt-generator-node", anchor: { after: "node_2" }, config: { template: "Hi {{e}}", variables: { e: "${workflow.variables.email}" } } },
    ]).dsl;
    expect(fail(d, [{ op: "configure_node", nodeId: "node_3", config: { variables: { e: "${workflow.variables.missing}" } } }])[0].code).toBe("BAD_REFERENCE");
    expect(fail(d, [{ op: "configure_node", nodeId: "node_2", config: { variables: { x: "${node_3.output.text}" } } }])[0].code).toBe("BAD_REFERENCE");
    expect(fail(d, [{ op: "configure_node", nodeId: "node_2", config: { variables: { "bad-name": "x" } } }])[0].code).toBe("INVALID_CONFIG");
  });
});

describe("batching", () => {
  it("is atomic and reports the failing opIndex", () => {
    const errs = fail(emptyDsl("t"), [TRIGGER, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_99" } }]);
    expect(errs[0]).toMatchObject({ opIndex: 1, code: "UNKNOWN_NODE" });
  });
  it("resolves $aliases in ids and references", () => {
    const r = ok(emptyDsl("t"), [
      TRIGGER,
      { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, as: "calc", config: { code: "export async function code(inputs) { return { n: 1 }; }" } },
      { op: "add_router", anchor: { after: "$calc" }, as: "r", branches: [{ name: "Big", conditions: { match: "all", rules: [{ field: "${$calc.output.n}", operator: "greater_than", value: 0 }] } }, { name: "Else", isDefault: true }] },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
    ]);
    expect(r.created).toMatchObject({ $calc: "node_2", $r: "node_3", "$r.merge": "node_4" });
    expect(JSON.stringify(node(r.dsl, "node_3").executionInfo?.conditions)).toContain("${node_2.output.n}");
  });
});

describe("validator on raw DSL (baseline grading)", () => {
  it("flags malformed hand-written structures", () => {
    const d = ok(emptyDsl("t"), [TRIGGER, { op: "add_router", anchor: { after: "node_1" } }, { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } } }]).dsl;
    const noStamp = structuredClone(d);
    delete node(noStamp, "node_4").parentRouterId;
    expect(validate(noStamp).errors.map((e) => e.code)).toContain("PARENT_STAMP_MISMATCH");
    const noHandle = structuredClone(d);
    noHandle.edges.find((e) => e.sourceHandle === "node_2-output-default")!.sourceHandle = undefined;
    expect(validate(noHandle).errors.map((e) => e.code)).toEqual(expect.arrayContaining(["BRANCH_EDGE", "UNKNOWN_BRANCH_EDGE"]));
    const noMerge = structuredClone(d);
    noMerge.nodes = noMerge.nodes.filter((n) => n.type !== "merge");
    expect(validate(noMerge).errors.map((e) => e.code)).toContain("MISSING_MERGE");
  });
});

describe("shipped templates", () => {
  const dir = new URL("./fixtures/templates/", import.meta.url);
  for (const f of readdirSync(dir)) {
    it(`${f}: parses, validates, and stays editable`, () => {
      const dsl = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
      expect(parse(dsl).issues).toEqual([]);
      expect(validate(dsl).errors).toEqual([]);
      const router = dsl.nodes.find((n: any) => n.type === "router");
      const op: Operation = router
        ? { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: router.id, branchId: router.executionInfo.branches[0].id }, at: "end" } }
        : { op: "insert_node", nodeType: "wait-node", anchor: { before: "end" } };
      ok(dsl, [op]);
    });
  }
});

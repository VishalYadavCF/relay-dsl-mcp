import { describe, expect, it } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { WorkflowDsl, emptyDsl } from "../src/dsl/types.js";
import { applyOperations } from "../src/engine.js";
import { Operation } from "../src/ops/schemas.js";
import { validate } from "../src/validate/validate.js";
import { runCheck } from "../eval/checks.js";
import { TASKS } from "../eval/tasks.js";

// Regressions for the Codex review of 2026-09-26.
const catalog = fixtureCatalog();
const run = (dsl: WorkflowDsl, ops: Operation[]) => applyOperations(dsl, ops, catalog);
const ok = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = run(dsl, ops);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.dsl;
};
const errCode = (dsl: WorkflowDsl, ops: Operation[]) => {
  const r = run(dsl, ops);
  if (r.ok) throw new Error("expected failure");
  return r.errors[0].code;
};
const codes = (dsl: WorkflowDsl) => validate(dsl, catalog).errors.map((e) => e.code);
const T: Operation = { op: "set_trigger", nodeType: "event_payment_success_001" };
const amt = "${node_1.output.data.order.order_amount}";

describe("codex review fixes", () => {
  it("#3 JS template literals in an existing canvas code node are not workflow references", () => {
    // New code steps are code.run_code (where ${...} IS a reference); canvas code nodes keep their own rule.
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" } }]);
    const n = d.nodes.find((x) => x.id === "node_2")!;
    Object.assign(n, { type: "js_code", data: { ...n.data, id: "code-node", type: "js_code" }, executionInfo: { config: { sourceCode: { code: "export const code = (input) => `Hello ${input.name}`;" }, arguments: {} } } });
    expect(codes(d)).toEqual([]);
  });

  it("#2 add_branch inserts before the trailing default branch", () => {
    const d = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" }, branches: [{ name: "Big", conditions: { match: "all", rules: [{ field: amt, operator: "greater_than", value: "100" }] } }, { name: "Otherwise", isDefault: true }] }, { op: "add_branch", routerId: "node_2", name: "Small", conditions: { match: "all", rules: [{ field: amt, operator: "less_than", value: "10" }] } }]);
    expect(d.nodes.find((n) => n.id === "node_2")!.executionInfo!.branches.map((b: any) => b.name)).toEqual(["Big", "Small", "Otherwise"]);
    expect(errCode(d, [{ op: "add_branch", routerId: "node_2", name: "small" }])).toBe("INVALID_ARGS");
  });

  it("remove_branch keeps at least two branches (canvas rule)", () => {
    const d = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" } }]);
    expect(errCode(d, [{ op: "remove_branch", routerId: "node_2", branchId: "branch-1" }])).toBe("INVALID_ARGS");
  });

  it("#4 an approval merge inside a router branch carries the branch stamps", () => {
    const d = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" } }, { op: "insert_node", nodeType: "slack.request_approval_direct_message", anchor: { inBlock: { blockId: "node_2", branchId: "branch-1" } } }]);
    const approvalMerge = d.nodes.find((n) => n.type === "merge" && n._ownerRouterId === "node_5")!;
    expect(approvalMerge).toMatchObject({ parentRouterId: "node_2", parentBranchId: "branch-1", parentBranchNodeType: "router" });
    const outerMerge = d.nodes.find((n) => n._ownerRouterId === "node_2")!;
    expect(outerMerge.parentRouterId).toBeUndefined();
    expect(codes(d)).toEqual([]);
  });

  it("#5/#6 malformed raw DSL never crashes the validator", () => {
    const base = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" } }]);
    const cyclic = structuredClone(base);
    delete cyclic.nodes.find((n) => n.type === "merge")!._ownerRouterId;
    cyclic.edges.find((e) => e.sourceHandle === "node_2-output-branch-1")!.target = "node_2";
    expect(() => validate(cyclic, catalog)).not.toThrow();
    expect(codes(cyclic).length).toBeGreaterThan(0);
    const nullConds = structuredClone(base);
    nullConds.nodes.find((n) => n.id === "node_2")!.executionInfo!.conditions = null;
    expect(codes(nullConds)).toContain("EXECUTION_INFO_SHAPE");
    const badGroups = structuredClone(base);
    badGroups.nodes.find((n) => n.id === "node_2")!.executionInfo!.conditions = { "branch-1": { groups: "bad" } };
    expect(codes(badGroups)).toContain("EXECUTION_INFO_SHAPE");
  });

  it("#7 raw piece config with wrong value types is an error", () => {
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_1" } }]);
    d.nodes.find((n) => n.id === "node_2")!.executionInfo!.config = { receiver: { invalid: true } };
    expect(codes(d)).toContain("INVALID_CONFIG");
  });

  it("#8 scheduled waits are checked like the canvas", () => {
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" } }]);
    expect(errCode(d, [{ op: "configure_node", nodeId: "node_2", config: { waitType: "scheduled_date", dateInputMode: "date", scheduledDateVar: "nonsense", offsetDirection: "before", offsetValue: "-1" } }])).toBe("INVALID_CONFIG");
    ok(d, [{ op: "configure_node", nodeId: "node_2", config: { waitType: "scheduled_date", dateInputMode: "variable", scheduledDateVar: "${node_1.output.data.order.order_expiry_time}", offsetDirection: "before", offsetValue: "1", offsetUnit: "hours" } }]);
  });

  it("#9 deleting a set-variable node clears references to its variables", () => {
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "set-variable-node", anchor: { after: "node_1" }, config: { variables: { foo: "x" } } }, { op: "insert_node", nodeType: "prompt-generator-node", anchor: { after: "node_2" }, config: { template: "Hi {{a}}", variables: { a: "${workflow.variables.foo}" } } }]);
    const after = ok(d, [{ op: "delete_node", nodeId: "node_2" }]);
    expect(after.nodes.find((n) => n.id === "node_3")!.executionInfo!.config.variables.a).toBe("");
  });

  it("#10 duplicate conditions are order-independent and checked on raw DSL", () => {
    const rule = (f: string, v: string) => ({ field: `\${node_1.output.${f}}`, operator: "equals" as const, value: v });
    const e = errCode(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" }, branches: [{ name: "A", conditions: { match: "all", rules: [rule("x", "1"), rule("y", "2")] } }, { name: "B", conditions: { match: "all", rules: [rule("y", "2"), rule("x", "1")] } }, { name: "C", isDefault: true }] }]);
    expect(e).toBe("DUPLICATE_CONDITIONS");
    const d = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" }, branches: [{ name: "A", conditions: { match: "all", rules: [rule("x", "1")] } }, { name: "C", isDefault: true }] }]);
    const r = d.nodes.find((n) => n.id === "node_2")!;
    r.executionInfo!.conditions.default = structuredClone(r.executionInfo!.conditions["branch-1"]);
    expect(codes(d)).toContain("DUPLICATE_CONDITIONS");
  });

  it("#11 unknown / inconsistent node types are errors", () => {
    const d = ok(emptyDsl("t"), [T, { op: "insert_node", nodeType: "wait-node", anchor: { after: "node_1" } }]);
    d.nodes.find((n) => n.id === "node_2")!.type = "nonexistent";
    expect(codes(d)).toContain("UNKNOWN_NODE_TYPE");
    d.nodes.find((n) => n.id === "node_2")!.type = "prompt";
    expect(codes(d)).toContain("NODE_TYPE_MISMATCH");
  });

  it("#12 eval checks reject the swapped-branch and identity-code solutions", () => {
    const b2 = TASKS.find((t) => t.id === "b2-router")!;
    const swapped = ok(emptyDsl("t"), [
      { op: "set_trigger", nodeType: "event_refund_status_001" },
      { op: "add_router", anchor: { after: "node_1" }, as: "r", branches: [{ name: "Large", conditions: { match: "all", rules: [{ field: "${node_1.output.data.refund.refund_amount}", operator: "greater_than", value: "5000" }] } }, { name: "Otherwise", isDefault: true }] },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$r", branchId: "default" } } },
    ]);
    expect(b2.checks.every((c) => runCheck(swapped, c))).toBe(false);
    const b1 = TASKS.find((t) => t.id === "b1-linear")!;
    const identity = ok(emptyDsl("t"), [
      { op: "set_trigger", nodeType: "event_payment_success_001" },
      { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" } },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_2" }, config: { receiver: "finance@acme.test", subject: "Payment received", body: "${node_1.output.data.order.order_id}" } },
    ]);
    expect(b1.checks.every((c) => runCheck(identity, c))).toBe(false);
  });
});

describe("batch aliases for secondary ids", () => {
  it("resolves $alias.key (e.g. $r.merge) in anchors", () => {
    const d = ok(emptyDsl("t"), [T, { op: "add_router", anchor: { after: "node_1" }, as: "r" }, { op: "insert_node", nodeType: "wait-node", anchor: { after: "$r.merge" } }]);
    expect(d.edges.some((e) => e.source === "node_3" && e.target === "node_4")).toBe(true);
  });
});

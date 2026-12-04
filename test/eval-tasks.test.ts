import { describe, expect, it } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { emptyDsl } from "../src/dsl/types.js";
import { applyOperations } from "../src/engine.js";
import { Operation } from "../src/ops/schemas.js";
import { validate } from "../src/validate/validate.js";
import { describeCheck, runCheck } from "../eval/checks.js";
import { TASKS } from "../eval/tasks.js";

const catalog = fixtureCatalog();
const q = (s: string) => s;

// Reference solutions: prove every task is solvable and every check is satisfiable.
const GOLD: Record<string, Operation[]> = {
  "b1-linear": [
    { op: "set_trigger", nodeType: "event_payment_success_001" },
    { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_1" }, config: { code: "export async function code(inputs) { return { amountInPaise: inputs.amount * 100 }; }", inputs: { amount: q("${node_1.output.data.order.order_amount}") } } },
    { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_2" }, config: { receiver: "finance@acme.test", subject: "Payment received", body: q("Order ${node_1.output.data.order.order_id}") } },
  ],
  "b2-router": [
    { op: "set_trigger", nodeType: "event_refund_status_001" },
    { op: "add_router", anchor: { after: "node_1" }, as: "r", branches: [{ name: "Large", conditions: { match: "all", rules: [{ field: q("${node_1.output.data.refund.refund_amount}"), operator: "greater_than", value: 5000 }] } }, { name: "Otherwise", isDefault: true }] },
    { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, config: { userId: "U123", text: "Large refund" } },
    { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "default" } }, config: { receiver: "support@acme.test", subject: "Refund update", body: "A refund changed" } },
  ],
  "b3-approval": [
    { op: "set_trigger", nodeType: "event_refund_status_001" },
    { op: "insert_node", nodeType: "slack.request_approval_direct_message", anchor: { after: "node_1" }, as: "a", config: { userId: "U42", text: "Approve refund?" } },
    { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "node_3", branchId: "branch-approved" } }, config: { receiver: "finance@acme.test", subject: "Refund approved", body: "Approved" } },
    { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "node_3", branchId: "branch-rejected" } }, config: { userId: "U42", text: "Refund rejected" } },
  ],
  "b4-schedule": [
    { op: "set_trigger", nodeType: "event_scheduled_simple_001", config: { triggerInterval: "Days", intervalValue: 1, triggerAtHour: 9 } },
    { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_2" }, config: { receiver: "ops@acme.test", subject: "Daily digest", body: "See attached data" } },
  ],
  "b5-loop": [
    { op: "set_trigger", nodeType: "event_abandoned_cart_001" },
    { op: "add_loop", anchor: { after: "node_1" }, items: q("${node_1.output.data.cart.items}"), as: "l" },
    { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$l" } }, config: { userId: "U7", text: q("Item: ${$l.output.item.name}") } },
  ],
  "b6-variables": [
    { op: "set_trigger", nodeType: "event_payment_failed_001" },
    { op: "insert_node", nodeType: "set-variable-node", anchor: { after: "node_1" }, config: { variables: { customerEmail: q("${node_1.output.data.customer_details.customer_email}") } } },
    { op: "insert_node", nodeType: "prompt-generator-node", anchor: { after: "node_2" }, config: { template: "Write a friendly payment retry reminder for {{email}}", variables: { email: q("${workflow.variables.customerEmail}") } } },
    { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_3" }, config: { receiver: q("${workflow.variables.customerEmail}"), subject: "Payment failed", body: q("${node_3.output.prompt}") } },
  ],
  "e1-insert-in-branch": [{ op: "insert_node", nodeType: "wait-node", anchor: { before: "node_4" }, config: { durationValue: "10", durationUnit: "minutes" } }],
  "e2-delete-router": [{ op: "delete_node", nodeId: "node_2" }],
  "e3-remove-branch": [{ op: "remove_branch", routerId: "node_2", branchId: "branch-2" }],
  "e4-switch-trigger": [{ op: "set_trigger", nodeType: "event_payment_success_001" }],
  "e5-end-branch": [{ op: "end_branch", routerId: "node_2", branchId: "default" }],
  "e6-loop-router": [{ op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "node_4", branchId: "branch-1" } }, config: { userId: "U9", text: q("${node_2.output.item.name}") } }],
  "t1-nested-loop": [{ op: "insert_node", nodeType: "slack.send_direct_message", anchor: { after: "node_4" }, config: { userId: "U3", text: q("${node_2.output.item.variants}") } }],
  "t2-end-all": [],
  "t3-forward-ref": [{ op: "delete_node", nodeId: "node_3" }, { op: "insert_node", nodeType: "code.run_code", anchor: { before: "node_2" }, as: "c", config: { code: "export async function code(inputs) { return { codeResult: 1 }; }" } }, { op: "configure_node", nodeId: "node_2", config: { body: q("${$c.output.codeResult}") } }],
};

describe("eval tasks", () => {
  for (const t of TASKS) {
    it(`${t.id}: fixture builds; gold solution passes every check`, () => {
      const fx = applyOperations(emptyDsl(t.id), t.fixture, catalog);
      if (!fx.ok) throw new Error(`fixture: ${JSON.stringify(fx.errors)}`);
      const gold = GOLD[t.id];
      const r = gold.length ? applyOperations(fx.dsl, gold, catalog) : fx;
      if (!r.ok) throw new Error(`gold: ${JSON.stringify(r.errors)}`);
      expect(validate(r.dsl, catalog).errors).toEqual([]);
      const failed = t.checks.filter((c) => !runCheck(r.dsl, c)).map(describeCheck);
      expect(failed).toEqual([]);
    });
  }
  it("fixtures for edit tasks do NOT already pass (the task requires work)", () => {
    for (const t of TASKS.filter((x) => x.group === "edit")) {
      const fx = applyOperations(emptyDsl(t.id), t.fixture, catalog);
      if (!fx.ok) throw new Error(t.id);
      expect(t.checks.every((c) => runCheck(fx.dsl, c)), t.id).toBe(false);
    }
  });
});

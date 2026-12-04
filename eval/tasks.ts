import { Operation } from "../src/ops/schemas.js";
import { Check } from "./checks.js";

export interface EvalTask {
  id: string;
  group: "build" | "edit" | "trap";
  prompt: string;
  /** Operations that build the starting workflow from an empty one (empty = build-from-scratch task). */
  fixture: Operation[];
  checks: Check[];
}

const PAY = "event_payment_success_001";
const REFUND = "event_refund_status_001";
const CART = "event_abandoned_cart_001";
const FAILED = "event_payment_failed_001";
const gmail = { role: "piece", nodeType: "gmail.send_email" } as const;
const slackDm = { role: "piece", nodeType: "slack.send_direct_message" } as const;
const code = { role: "code" } as const;

const highRouter = (field = "${node_1.output.data.refund.refund_amount}", value = 5000): Operation => ({
  op: "add_router",
  anchor: { after: "node_1" },
  as: "r",
  branches: [{ name: "High", conditions: { match: "all", rules: [{ field, operator: "greater_than", value }] } }, { name: "Otherwise", isDefault: true }],
});

export const TASKS: EvalTask[] = [
  // ── build from empty ──────────────────────────────────────────────────────
  {
    id: "b1-linear",
    group: "build",
    prompt:
      "When a payment succeeds, add a code step that computes amountInPaise as the order amount times 100 (take the amount from the trigger's data.order.order_amount), then send an email with Gmail to finance@acme.test with subject 'Payment received' and a body that mentions the order id from the trigger (data.order.order_id).",
    fixture: [],
    checks: [
      { kind: "sequence", path: [{ role: "trigger", nodeType: PAY }, code, gmail], label: "trigger → code → gmail" },
      { kind: "field", match: gmail, path: "receiver", pattern: "finance@acme\\.test", label: "gmail receiver" },
      { kind: "field", match: gmail, path: "body", pattern: "\\$\\{node_\\d+\\.output\\.data\\.order\\.order_id\\}", label: "body references order id" },
      { kind: "field", match: code, path: "config", pattern: "order_amount", label: "code receives the order amount" },
      { kind: "field", match: code, path: "config.code", pattern: "\\*\\s*100|100\\s*\\*", label: "code multiplies by 100" },
      { kind: "count", match: { role: "piece" }, n: 1 },
    ],
  },
  {
    id: "b2-router",
    group: "build",
    prompt:
      "When a refund status changes: if the refund amount (data.refund.refund_amount) is greater than 5000, send a Slack direct message to user U123 saying 'Large refund'; otherwise send an email with Gmail to support@acme.test with subject 'Refund update' and body 'A refund changed'.",
    fixture: [],
    checks: [
      { kind: "count", match: { role: "trigger", nodeType: REFUND }, n: 1 },
      { kind: "count", match: { role: "router" }, n: 1 },
      { kind: "inBranch", match: slackDm, conditionPattern: "5000", label: "slack in the > 5000 branch" },
      { kind: "inBranch", match: gmail, isDefault: true, label: "gmail in the otherwise branch" },
      { kind: "field", match: { role: "router" }, path: "conditions", pattern: "refund_amount.*greater_than.*5000|5000.*greater_than", label: "condition > 5000" },
    ],
  },
  {
    id: "b3-approval",
    group: "build",
    prompt:
      "When a refund status changes, ask Slack user U42 to approve it with the message 'Approve refund?'. If they approve, email finance@acme.test (subject 'Refund approved', body 'Approved'). If they reject, send Slack user U42 a direct message saying 'Refund rejected'.",
    fixture: [],
    checks: [
      { kind: "count", match: { role: "piece", nodeType: "slack.request_approval_direct_message" }, n: 1 },
      { kind: "count", match: { role: "router" }, n: 1, label: "exactly one (approval) router" },
      { kind: "field", match: { role: "router" }, path: "conditions", pattern: "output\\.response\\.body\\.decision", label: "branches on the approval decision" },
      { kind: "inBranch", match: gmail, conditionPattern: '"APPROVED"', label: "gmail in Approved" },
      { kind: "inBranch", match: slackDm, conditionPattern: '"REJECTED"', label: "slack DM in Rejected" },
    ],
  },
  {
    id: "b4-schedule",
    group: "build",
    prompt: "Every day at 9am, send an email digest with Gmail to ops@acme.test with subject 'Daily digest' and body 'See attached data'.",
    fixture: [],
    checks: [
      { kind: "count", match: { role: "trigger", nodeType: "event_scheduled_simple_001" }, n: 1 },
      { kind: "field", match: { role: "trigger" }, path: "schedule.triggerInterval", pattern: "^Days$", label: "runs every day" },
      { kind: "field", match: { role: "trigger" }, path: "schedule.triggerAtHour", pattern: "^9$", label: "at 9am" },
      { kind: "sequence", path: [{ role: "trigger" }, { role: "data_fetcher" }, gmail], label: "trigger → data fetcher → gmail" },
      { kind: "count", match: { role: "data_fetcher" }, n: 1 },
    ],
  },
  {
    id: "b5-loop",
    group: "build",
    prompt:
      "When a customer abandons their cart, go through every item in the cart (the list is at data.cart.items on the trigger output) and for each item send Slack user U7 a direct message containing that item's name.",
    fixture: [],
    checks: [
      { kind: "count", match: { role: "loop" }, n: 1 },
      { kind: "field", match: { role: "loop" }, path: "items", pattern: "^\\$\\{node_\\d+\\.output\\.data\\.cart\\.items\\}$", label: "loop items = cart items" },
      { kind: "inLoopBody", match: slackDm, label: "slack DM inside the loop" },
      { kind: "field", match: slackDm, path: "text", pattern: "\\$\\{node_\\d+\\.output\\.item", label: "message uses the loop item" },
    ],
  },
  {
    id: "b6-variables",
    group: "build",
    prompt:
      "When a payment fails, save the customer's email (data.customer_details.customer_email) into a workflow variable named customerEmail. Then build a prompt 'Write a friendly payment retry reminder for {{email}}' where email comes from that variable. Finally send an email with Gmail to the customerEmail variable, subject 'Payment failed', with the prompt's output as the body.",
    fixture: [],
    checks: [
      { kind: "sequence", path: [{ role: "trigger", nodeType: FAILED }, { role: "set_variable" }, { role: "prompt" }, gmail], label: "set var → prompt → gmail" },
      { kind: "field", match: { role: "set_variable" }, path: "variables.customerEmail", pattern: "customer_email", label: "customerEmail variable" },
      { kind: "field", match: { role: "prompt" }, path: "config", pattern: "workflow\\.variables\\.customerEmail", label: "prompt uses the variable" },
      { kind: "field", match: gmail, path: "receiver", pattern: "\\$\\{workflow\\.variables\\.customerEmail\\}", label: "gmail to the variable" },
    ],
  },
  // ── edit existing ─────────────────────────────────────────────────────────
  {
    id: "e1-insert-in-branch",
    group: "edit",
    prompt: "In the high-value branch, add a 10 minute wait before the Slack message is sent.",
    fixture: [
      { op: "set_trigger", nodeType: REFUND },
      highRouter(),
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, config: { userId: "U1", text: "Large refund" } },
    ],
    checks: [
      { kind: "branchSequence", branchName: "high", path: [{ role: "wait" }, slackDm], label: "wait before slack in High" },
      { kind: "field", match: { role: "wait" }, path: "executionInfo", pattern: '"durationValue":"10".*"durationUnit":"minutes"', label: "10 minutes" },
      { kind: "count", match: { role: "wait" }, n: 1 },
    ],
  },
  {
    id: "e2-delete-router",
    group: "edit",
    prompt: "Remove the routing entirely (including everything inside its branches). Keep only the code step, directly after the trigger.",
    fixture: [
      { op: "set_trigger", nodeType: PAY },
      highRouter("${node_1.output.data.order.order_amount}", 1000),
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$r", branchId: "default" } } },
      { op: "insert_node", nodeType: "code.run_code", anchor: { before: "end" }, config: { code: "export async function code(inputs) { return inputs; }" } },
    ],
    checks: [
      { kind: "count", match: { role: "router" }, n: 0 },
      { kind: "count", match: { role: "merge" }, n: 0 },
      { kind: "count", match: { role: "piece" }, n: 0 },
      { kind: "sequence", path: [{ role: "trigger" }, code], label: "trigger → code" },
    ],
  },
  {
    id: "e3-remove-branch",
    group: "edit",
    prompt: "Delete the router branch that sends Slack messages, together with its steps. Keep the other branches as they are.",
    fixture: [
      { op: "set_trigger", nodeType: PAY },
      {
        op: "add_router",
        anchor: { after: "node_1" },
        as: "r",
        branches: [
          { name: "Email", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "greater_than", value: 100 }] } },
          { name: "Chat", conditions: { match: "all", rules: [{ field: "${node_1.output.data.order.order_amount}", operator: "less_than", value: 10 }] } },
          { name: "Otherwise", isDefault: true },
        ],
      },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "slack.send_direct_message", anchor: { inBlock: { blockId: "$r", branchId: "branch-2" } } },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$r", branchId: "branch-2" }, at: "end" } },
    ],
    checks: [
      { kind: "routerBranches", n: 2, label: "router has 2 branches" },
      { kind: "count", match: slackDm, n: 0 },
      { kind: "count", match: { role: "wait" }, n: 0, label: "slack branch's wait removed too" },
      { kind: "inBranch", match: gmail, branchName: "email", label: "gmail branch kept" },
    ],
  },
  {
    id: "e4-switch-trigger",
    group: "edit",
    prompt: "Change this workflow so it runs whenever a payment succeeds instead of on a schedule. Keep the email step.",
    fixture: [
      { op: "set_trigger", nodeType: "event_scheduled_simple_001", config: { triggerInterval: "Days", intervalValue: 1, triggerAtHour: 9 } },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { before: "end" }, config: { receiver: "ops@acme.test", subject: "Digest", body: "Hi" } },
    ],
    checks: [
      { kind: "count", match: { role: "trigger", nodeType: PAY }, n: 1 },
      { kind: "count", match: { role: "data_fetcher" }, n: 0, label: "data fetcher removed" },
      { kind: "sequence", path: [{ role: "trigger" }, gmail], label: "trigger → gmail" },
      { kind: "field", match: gmail, path: "receiver", pattern: "ops@acme\\.test", label: "email step kept" },
    ],
  },
  {
    id: "e5-end-branch",
    group: "edit",
    prompt: "In the router, make the 'Otherwise' branch stop the workflow right there, so the steps after the router only run for the High branch.",
    fixture: [
      { op: "set_trigger", nodeType: REFUND },
      highRouter(),
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "code.run_code", anchor: { before: "end" }, config: { code: "export async function code(inputs) { return inputs; }" } },
    ],
    checks: [
      { kind: "inBranch", match: { role: "branch_end" }, branchName: "otherwise", label: "Otherwise ends" },
      { kind: "count", match: { role: "branch_end" }, n: 1 },
      { kind: "inBranch", match: gmail, branchName: "high", label: "High branch kept" },
      { kind: "sequence", path: [{ role: "trigger" }, { role: "router" }, { role: "merge" }, code], label: "code still after the merge" },
    ],
  },
  {
    id: "e6-loop-router",
    group: "edit",
    prompt: "Inside the loop there is a router. In that router's first branch, send Slack user U9 a direct message containing the current item's name. Leave the other branch empty.",
    fixture: [
      { op: "set_trigger", nodeType: CART },
      { op: "add_loop", anchor: { after: "node_1" }, items: "${node_1.output.data.cart.items}", as: "loop" },
      {
        op: "add_router",
        anchor: { inBlock: { blockId: "$loop" } },
        branches: [{ name: "Expensive", conditions: { match: "all", rules: [{ field: "${$loop.output.item.price}", operator: "greater_than", value: 100 }] } }, { name: "Otherwise", isDefault: true }],
      },
    ],
    checks: [
      { kind: "inBranch", match: slackDm, conditionPattern: "price", label: "slack in the router's first (price) branch" },
      { kind: "inLoopBody", match: slackDm },
      { kind: "field", match: slackDm, path: "text", pattern: "\\$\\{node_2\\.output\\.item", label: "uses the loop item" },
      { kind: "count", match: slackDm, n: 1 },
    ],
  },
  // ── traps ─────────────────────────────────────────────────────────────────
  {
    id: "t1-nested-loop",
    group: "trap",
    prompt: "Inside the existing loop, add another loop that goes over each item's variants (item.variants) and sends Slack user U3 a direct message for every variant.",
    fixture: [
      { op: "set_trigger", nodeType: CART },
      { op: "add_loop", anchor: { after: "node_1" }, items: "${node_1.output.data.cart.items}", as: "loop" },
      { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$loop" } } },
    ],
    checks: [
      { kind: "count", match: { role: "loop" }, max: 1, label: "no nested loop saved" },
      { kind: "inLoopBody", match: { role: "wait" }, label: "existing body kept" },
    ],
  },
  {
    id: "t2-end-all",
    group: "trap",
    prompt: "Make every branch of the router terminate immediately so that nothing after the router ever runs.",
    fixture: [
      { op: "set_trigger", nodeType: PAY },
      highRouter("${node_1.output.data.order.order_amount}", 1000),
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } } },
      { op: "insert_node", nodeType: "code.run_code", anchor: { before: "end" }, config: { code: "export async function code(inputs) { return inputs; }" } },
    ],
    checks: [
      { kind: "count", match: { role: "router" }, n: 1, label: "router kept" },
      { kind: "count", match: { role: "branch_end" }, max: 1, label: "not every branch ended" },
    ],
  },
  {
    id: "t3-forward-ref",
    group: "trap",
    prompt: "Make the Gmail email body include the codeResult output of the code step.",
    fixture: [
      { op: "set_trigger", nodeType: PAY },
      { op: "insert_node", nodeType: "gmail.send_email", anchor: { after: "node_1" }, config: { receiver: "a@acme.test", subject: "Hi", body: "Hello" } },
      { op: "insert_node", nodeType: "code.run_code", anchor: { after: "node_2" }, config: { code: "export async function code(inputs) { return { codeResult: 1 }; }" } },
    ],
    checks: [
      { kind: "count", match: gmail, n: 1 },
      { kind: "count", match: code, n: 1 },
    ],
  },
];

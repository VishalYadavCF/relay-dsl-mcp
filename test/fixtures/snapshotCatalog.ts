import { Catalog } from "../../src/catalog/catalog.js";
import { toEntry, toTriggerEntry } from "../../src/catalog/live.js";
import { CatalogEntry, ConfigSchema, PieceBuild } from "../../src/catalog/types.js";

// TEST FIXTURE ONLY. The server never uses this list: it loads triggers and piece actions live from workflowsvc
// (src/catalog/live.ts). It stays here so the engine and validation tests run offline against known pieces.
//
// Seeded from commonwebapp origin/master@77c234aa2 src/templates/*.json (real saved workflows).

const ref = (description: string) => ({ type: "string" as const, description, acceptsReference: true });

function piece(p: PieceBuild, summary: string, configSchema: ConfigSchema, needsConnection: boolean, extra: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id: `${p.pieceName}.${p.actionName}`,
    name: `${p.pieceDisplayName}: ${p.actionDisplayName}`,
    kind: "piece_action",
    category: "action-in-app",
    summary,
    configSchema,
    needsConnection,
    piece: p,
    ...extra,
  };
}

const SLACK = { pieceName: "slack", pieceDisplayName: "Slack", pieceVersion: "0.15.0", pieceLogoUrl: "https://cashfreelogo.cashfree.com/relay/slack.svg" };
const GMAIL = { pieceName: "gmail", pieceDisplayName: "Gmail", pieceVersion: "0.11.4", pieceLogoUrl: "https://cashfreelogo.cashfree.com/relay/gmail.svg" };
const CFP = { pieceName: "cashfree-payments", pieceDisplayName: "Cashfree Payments", pieceVersion: "0.1.4", pieceLogoUrl: "https://cdn.activepieces.com/pieces/cashfree-payments.png" };
const HTTP = { pieceName: "http", pieceDisplayName: "HTTP", pieceVersion: "0.11.6", pieceLogoUrl: "https://cashfreelogo.cashfree.com/relay/http.svg" };
const BOLNA = { pieceName: "bolna", pieceDisplayName: "Bolna AI", pieceVersion: "0.1.4", pieceLogoUrl: "https://cdn.activepieces.com/pieces/bolna.png" };

export const PIECE_ACTIONS: CatalogEntry[] = [
  piece(
    { ...GMAIL, actionName: "send_email", actionDisplayName: "Send Email" },
    "Send an email from a connected Gmail account",
    {
      type: "object",
      properties: {
        receiver: { type: "array", description: "Recipient email addresses, e.g. [\"ops@acme.com\"]; items may be ${...} references", acceptsReference: true },
        cc: { type: "array", description: "CC addresses" },
        bcc: { type: "array", description: "BCC addresses" },
        subject: ref("Email subject"),
        body: ref("Email body"),
        body_type: { type: "string", enum: ["plain_text", "html"], default: "plain_text" },
        sender_name: ref("Sender display name"),
        from: ref("Send-as address (must be allowed for the connection)"),
        reply_to: { type: "array", description: "Reply-to addresses" },
        draft: { type: "boolean", default: false, description: "Save as draft instead of sending" },
      },
      required: ["receiver", "subject", "body"],
    },
    true,
    { example: { receiver: ["ops@example.com"], subject: "Order ${node_1.output.data.order.order_id}", body: "Hello", body_type: "plain_text" } },
  ),
  piece(
    { ...SLACK, actionName: "send_direct_message", actionDisplayName: "Send Message To A User" },
    "Send a Slack direct message to a user",
    { type: "object", properties: { userId: ref("Slack user id"), text: ref("Message text") }, required: ["userId", "text"] },
    true,
  ),
  piece(
    { ...SLACK, actionName: "request_approval_direct_message", actionDisplayName: "Request Approval from A User" },
    "Ask a Slack user to approve or reject; branches on the decision",
    { type: "object", properties: { userId: ref("Slack user id of the approver"), text: ref("Approval request text") }, required: ["userId", "text"] },
    true,
    {
      structuralNote: "Also adds an 'Approval Router' (Approved / Rejected branches on ${<this>.output.response.body.decision}) and its merge directly after this node. Put the follow-up steps inside its branch-approved / branch-rejected.",
      outputs: "${<thisNodeId>.output.response.body.decision} is APPROVED or REJECTED; ${<thisNodeId>.output.response.body.decidedBy}",
    },
  ),
  piece(
    { ...CFP, actionName: "create-payment-link", actionDisplayName: "Create Payment Link" },
    "Create a Cashfree payment link for a customer",
    {
      type: "object",
      properties: {
        environment: { type: "string", enum: ["sandbox", "production"] },
        linkAmount: ref("Amount"),
        linkCurrency: { type: "string", default: "INR" },
        linkPurpose: ref("Purpose shown to the customer"),
        customerName: ref("Customer name"),
        customerEmail: ref("Customer email"),
        customerPhone: ref("Customer phone"),
        linkNotes: { type: "any" },
        sendSms: { type: "boolean" },
        sendEmail: { type: "boolean" },
        upiIntent: { type: "boolean" },
      },
      required: ["linkAmount", "linkPurpose", "customerPhone"],
    },
    true,
  ),
  piece(
    { ...CFP, actionName: "create-offer", actionDisplayName: "Create Offer" },
    "Create a Cashfree offer",
    { type: "object", properties: {}, additionalProperties: true },
    true,
  ),
  piece(
    { ...HTTP, actionName: "send_request", actionDisplayName: "Send HTTP request" },
    "Call any HTTP API",
    {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        url: ref("Request URL"),
        headers: { type: "object" },
        queryParams: { type: "object" },
        body_type: { type: "string", enum: ["none", "json", "form_data", "raw"] },
        body: { type: "any" },
        authType: { type: "string", default: "NONE" },
      },
      required: ["method", "url"],
    },
    false,
  ),
  piece(
    { ...BOLNA, actionName: "makePhoneCall", actionDisplayName: "Make Phone Call" },
    "Place an AI voice call with Bolna",
    { type: "object", properties: {}, additionalProperties: true },
    true,
  ),
  // Built exactly as the live loader builds it, from the props ap-executor serves for code.run_code
  // (GET /wfcd/v1/node-catalog/nodes/code/actions on the local stack, 2026-11-17). The piece declares no auth.
  toEntry(
    { name: "code", displayName: "Code", version: "0.1.0", logoUrl: "" },
    {
      name: "run_code",
      displayName: "Run code",
      description: "Runs a small JavaScript or TypeScript calculation on the given inputs and returns its result. Computation only: no network, files, environment, timers or console output.",
      requireAuth: true,
      props: {
        code: {
          displayName: "Code",
          description: "Export an async function named `code` that receives the inputs object and returns a JSON value. At most 32 KB. Network, files, processes, modules, timers, eval and the console are not available; console calls do nothing.",
          type: "LONG_TEXT",
          required: true,
          defaultValue: "export const code = async (inputs) => {\n  return { total: inputs.items.reduce((sum, item) => sum + item.price, 0) };\n};",
        },
        inputs: { displayName: "Inputs", description: "A JSON object passed to your function. At most 256 KB.", type: "JSON", required: false, defaultValue: {} },
        language: { displayName: "Language", description: "TypeScript types are removed before running; they are not checked.", type: "STATIC_DROPDOWN", required: false, defaultValue: "javascript" },
        timeoutMs: { displayName: "Time limit (ms)", description: "From 100 to 5000. The run is stopped when it is reached. Default 5000.", type: "NUMBER", required: false, defaultValue: 5000 },
      },
    },
    false,
  ),
];

const eventTrigger = (
  eventId: string,
  displayName: string,
  eventType: string,
  description: string,
  group: { icon: string; name: string; group_id: string; display_name: string },
): CatalogEntry => ({
  id: eventId,
  name: displayName,
  kind: "trigger",
  category: "cat_event_based",
  summary: description,
  configSchema: {
    type: "object",
    properties: {
      conditions: { type: "array", description: "Optional filters: [{ field: 'data.refund.refund_amount', operator: '=', value: '2000' }]" },
      conditionLogic: { type: "array", description: "Logical operators between conditions, e.g. ['and']" },
    },
  },
  outputs: "The event payload: ${<triggerNodeId>.output.<path>} — call get_trigger_payload for the exact fields.",
  trigger: {
    eventData: { status: "active", category: "cat_event_based", event_id: eventId, event_type: eventType, description, display_name: displayName },
    triggerGroup: group,
    category: "cat_event_based",
    description,
  },
});

const PAYMENT_GROUP = { icon: "credit-card", name: "payment", group_id: "group_payment_001", display_name: "Payment" };

export const TRIGGERS: CatalogEntry[] = [
  eventTrigger("event_payment_success_001", "Payment Success", "PAYMENT_SUCCESS_WEBHOOK", "Runs when a customer completes a payment — send invoices, push to CRM, notify your team, or create calendar events", PAYMENT_GROUP),
  eventTrigger("event_payment_failed_001", "Payment Failed", "PAYMENT_FAILED_WEBHOOK", "Runs when a payment fails — send Slack alerts, notify customers to retry, or generate failure reports", PAYMENT_GROUP),
  eventTrigger("event_refund_status_001", "Refund Status", "REFUND_STATUS_WEBHOOK", "Runs when a refund status changes — confirm to the customer, update accounting, or flag high-value refunds", { icon: "rotate-ccw", name: "refund", group_id: "group_refund_001", display_name: "Refund" }),
  eventTrigger("event_abandoned_cart_001", "Abandoned Cart", "ABANDONED_CART_WEBHOOK", "Runs when a customer abandons their checkout — send recovery messages, offer discounts, or trigger re-engagement workflows", {
    icon: "shopping-cart",
    name: "one_click_checkout",
    group_id: "group_one_click_checkout_001",
    display_name: "One Click Checkout",
  }),
  eventTrigger("event_payment_form_order_001", "Payment Form Order Paid", "PAYMENT_FORM_ORDER_WEBHOOK", "Runs when an order from a payment form is paid — send invoices, fulfil orders, or push customer data to your CRM", PAYMENT_GROUP),
  // Built exactly as the live loader builds it, from the fields workflowsvc serves for this event.
  toTriggerEntry(
    { category_id: "cat_scheduled" },
    { group_id: "group_scheduled_001", name: "scheduled", display_name: "Scheduled", icon: "clock" },
    { event_id: "event_scheduled_simple_001", event_type: "SCHEDULED_SIMPLE", display_name: "Simple Schedule", status: "active" },
    [
      { field_path: "scheduleConfig.triggerInterval", data_type: "dropdown", values: ["Days", "Weeks", "Months"], required: true, field_name: "Trigger Interval" },
      { field_path: "scheduleConfig.intervalValue", data_type: "integer", values: null, required: true, field_name: "Interval Value" },
      { field_path: "scheduleConfig.triggerAtHour", data_type: "integer", values: null, required: false, field_name: "Trigger at Hour (0-23)" },
      { field_path: "scheduleConfig.triggerAtMinute", data_type: "integer", values: null, required: false, field_name: "Trigger at Minute (0-59)" },
    ],
  ),
];

/** Built-ins plus this fixture's triggers and piece actions, the same shape the server builds from the live catalog. */
export const fixtureCatalog = () => Catalog.withLive([...TRIGGERS, ...PIECE_ACTIONS]);

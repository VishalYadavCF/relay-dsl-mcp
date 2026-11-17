import { NodeId } from "../dsl/types.js";
import { CatalogEntry } from "./types.js";

// Mirrors built-in definitions at commonwebapp origin/master@77c234aa2
// (src/constants/nodeDefinitions.ts, src/utils/nodeUtils/index.ts).
export const BUILTINS: CatalogEntry[] = [
  {
    id: NodeId.CODE,
    name: "Code",
    kind: "builtin",
    category: "utils",
    summary: "Run custom JavaScript to transform data (no network access)",
    configSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Module exporting `export const code = (input) => { ... }`" },
        arguments: { type: "object", description: "Named inputs, values may be ${...} references", acceptsReference: true },
      },
      required: ["code"],
    },
    example: { code: "export const code = (input) => { return { total: input.amount * 2 }; };", arguments: { amount: "${node_1.output.data.order.order_amount}" } },
    outputs: "The returned object: ${<thisNodeId>.output.<key>} (e.g. ${node_2.output.total}). Inputs arrive as input.<argumentName>.",
  },
  {
    id: NodeId.PROMPT,
    name: "Prompt",
    kind: "builtin",
    category: "utils",
    summary: "Build a text prompt from a {{var}} template and variables",
    configSchema: {
      type: "object",
      properties: {
        template: { type: "string", description: "Text with {{name}} placeholders" },
        variables: { type: "object", description: "name → value (value may be a ${...} reference)", acceptsReference: true },
      },
      required: ["template"],
    },
    example: { template: "Summarise order {{orderId}}", variables: { orderId: "${node_1.output.data.order.order_id}" } },
    outputs: "The rendered text: ${<thisNodeId>.output.prompt}",
  },
  {
    id: NodeId.SET_VARIABLE,
    name: "Set Variable",
    kind: "builtin",
    category: "utils",
    summary: "Declare workflow variables readable downstream as ${workflow.variables.<name>}",
    configSchema: {
      type: "object",
      properties: { variables: { type: "object", description: "name → TEXT value (may be a ${...} reference). Numbers and true/false are stored as text, e.g. 500 becomes \"500\"; objects and arrays are rejected, pass JSON as a quoted string.", acceptsReference: true } },
      required: ["variables"],
    },
    example: { variables: { customerEmail: "${node_1.output.data.customer_details.customer_email}" } },
    outputs: "Each variable, anywhere downstream: ${workflow.variables.<name>}",
  },
  {
    id: NodeId.WAIT,
    name: "Wait",
    kind: "builtin",
    category: "wait",
    summary: "Pause for a duration or until a date before continuing",
    configSchema: {
      type: "object",
      properties: {
        waitType: { type: "string", enum: ["duration", "scheduled_date"], default: "duration" },
        durationValue: { type: "string", default: "5" },
        durationUnit: { type: "string", enum: ["seconds", "minutes", "hours", "days"], default: "minutes" },
        dateInputMode: { type: "string" },
        scheduledDateVar: { type: "string", acceptsReference: true },
        offsetDirection: { type: "string", enum: ["exact", "before", "after"] },
        offsetValue: { type: "string" },
        offsetUnit: { type: "string" },
      },
    },
    example: { waitType: "duration", durationValue: "10", durationUnit: "minutes" },
  },
  {
    id: NodeId.ROUTER,
    name: "Router",
    kind: "builtin",
    category: "flow",
    summary: "Split into conditional branches that re-join at a merge",
    configSchema: { type: "object", properties: {} },
    useOperation: "add_router",
    structuralNote: "Use add_router (not insert_node). Creates the router, its merge and one edge per branch.",
  },
  {
    id: NodeId.LOOP,
    name: "Loop",
    kind: "builtin",
    category: "flow",
    summary: "Repeat the body steps once per item of a list",
    configSchema: { type: "object", properties: { items: { type: "string", acceptsReference: true } }, required: ["items"] },
    useOperation: "add_loop",
    structuralNote: "Use add_loop (not insert_node). Creates the loop, its loop_end and the body edge. Loops cannot be nested.",
    outputs: "Inside the body only: ${<loopId>.output.item} (current element) and ${<loopId>.output.index}",
  },
];

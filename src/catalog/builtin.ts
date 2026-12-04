import { NodeId } from "../dsl/types.js";
import { CatalogEntry } from "./types.js";

/** The one code step the MCP offers: ap-executor's sandboxed piece action (Deno, see RUN_CODE_GUIDANCE). */
export const RUN_CODE_ID = "code.run_code";

/**
 * The canvas's own code node (data.id "code-node", type js_code) is deliberately NOT offered: workflowsvc runs it
 * through JsCodeSourceGuard (no async functions, for…of, Object-key iteration, …), which drafted code keeps
 * tripping over. New code steps are code.run_code; existing canvas code nodes still load, validate and configure.
 */
export const RETIRED_NODE_TYPES: Record<string, string> = {
  [NodeId.CODE]: RUN_CODE_ID,
  js_code: RUN_CODE_ID,
};

// Drafting guidance the MCP adds to a live piece action's get_node_type details. The live description already
// gives the per-field rules (32 KB code, 256 KB inputs, 100-5000 ms); this restates the contract in one place
// and adds what the live props do not say (output limit, how to reference the result, ${...} in code).
// Limits: ap-executor src/custom-nodes/code (common/limits.ts LIMITS).
export const PIECE_GUIDANCE: Record<string, Pick<CatalogEntry, "structuralNote" | "outputs" | "example">> = {
  [RUN_CODE_ID]: {
    structuralNote:
      "Contract: `code` is a module that exports `async function code(inputs)` (or `export const code = async (inputs) => ...`) and returns a JSON value. " +
      "It runs in an isolated sandbox: at most 5 s (timeoutMs 100-5000 ms), no network, files, environment variables, timers, modules, eval or console; code at most 32 KB, inputs and output at most 256 KB each. " +
      "Pass workflow data through `inputs` (values may be ${...} references; a value that is exactly one reference keeps its type) and read it as inputs.<name>. " +
      "Every ${...} inside `code` is read by the workflow as a reference and resolved before the code runs, so never write JS template-literal interpolation (`${x}`) in code: use string concatenation (\"Hi \" + inputs.name).",
    outputs: "The returned value itself: ${<thisNodeId>.output.<key>} (e.g. ${node_2.output.total}).",
    example: {
      code: "export async function code(inputs) {\n  return { total: inputs.items.reduce((sum, item) => sum + item.price, 0) };\n}",
      inputs: { items: "${node_1.output.data.cart.items}" },
    },
  },
};

// Mirrors built-in definitions at commonwebapp origin/master@77c234aa2
// (src/constants/nodeDefinitions.ts, src/utils/nodeUtils/index.ts), minus the retired canvas code node.
export const BUILTINS: CatalogEntry[] = [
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

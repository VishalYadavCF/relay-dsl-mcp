import { z } from "zod";

// Flat on purpose: several function-calling stacks (seen with hpoc + Gemini) collapse `anyOf`
// to its last variant, so tool schemas avoid unions and the server enforces exclusivity.
export const AnchorSchema = z
  .object({
    after: z.string().optional().describe("Insert directly after this node. After a merge/loop_end means after the whole block."),
    before: z.string().optional().describe("Insert directly before this node."),
    inBlock: z
      .object({
        blockId: z.string().describe("Router or loop node id"),
        branchId: z.string().optional().describe("Router branch id; defaults to 'body' for loops"),
      })
      .optional()
      .describe("Insert inside a router branch or loop body"),
    at: z.enum(["start", "end"]).optional().describe("With inBlock: start or end of the branch (default end)"),
  })
  .superRefine((a, ctx) => {
    const n = [a.after, a.before, a.inBlock].filter((x) => x !== undefined).length;
    if (n !== 1) ctx.addIssue({ code: "custom", message: "anchor needs exactly one of after | before | inBlock" });
  })
  .describe("Where to insert: exactly one of { after: nodeId } | { before: nodeId } | { inBlock: { blockId, branchId? }, at? }. Use node ids from get_workflow; never edge ids.");

export const ConditionRuleSchema = z.object({
  field: z.string().describe("Usually a reference, e.g. ${node_1.output.data.order.order_amount}"),
  operator: z.enum([
    "equals",
    "not_equals",
    "greater_than",
    "less_than",
    "greater_than_or_equal",
    "less_than_or_equal",
    "contains",
    "equals_ignore_case",
    "starts_with",
    "ends_with",
    "is_empty",
    "is_not_empty",
  ]),
  value: z.coerce.string().optional().describe("Value to compare against (numbers may be given as strings)"),
});

export const ConditionsSchema = z
  .object({
    match: z.enum(["all", "any"]).default("all").describe("all = AND, any = OR"),
    rules: z.array(ConditionRuleSchema).min(1),
  })
  .describe("Branch condition: rules combined with AND (all) or OR (any)");

export const BranchInputSchema = z.object({
  name: z.string(),
  isDefault: z.boolean().optional().describe("Fallback branch taken when no other branch matches"),
  conditions: ConditionsSchema.optional(),
});

// Gemini (via hpoc's geminiSafeSchema) rejects propertyNames/const and strips additionalProperties,
// and OBJECT schemas need at least one declared property — hence a declared connectionId + catchall.
// connectionId is declared as a string (list_connections returns strings) but a number is accepted too: it is
// coerced to its string form here and configure.ts saves a numeric id as a number, exactly as the canvas does.
const ConnectionId = z
  .preprocess((v) => (typeof v === "number" ? String(v) : v), z.string())
  .optional()
  .describe('Connection id from list_connections, e.g. "20" (a number such as 20 is accepted too)');
export const ConfigObjectSchema = z
  .object({ connectionId: ConnectionId })
  .catchall(z.any())
  .describe("Config fields as described by get_node_type (e.g. { receiver, subject, body }). A JSON string is also accepted.");
const Config = z.preprocess((v) => (typeof v === "string" ? safeParse(v) : v), ConfigObjectSchema);
function safeParse(v: string) {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}
const As = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional().describe("Batch alias: later operations may use \"$<alias>\" in place of the created node id");

export const OpShapes = {
  set_trigger: {
    nodeType: z.string().describe("Trigger id from list_node_types (kind=trigger)"),
    config: Config.optional(),
  },
  insert_node: {
    nodeType: z.string().describe("Node type id from list_node_types (piece action such as code.run_code, or built-in such as wait-node)"),
    anchor: AnchorSchema,
    name: z.string().optional(),
    config: Config.optional(),
  },
  add_router: {
    anchor: AnchorSchema,
    name: z.string().optional(),
    branches: z.array(BranchInputSchema).min(1).optional().describe("Defaults to [Branch 1, Otherwise(default)]"),
    executionType: z.enum(["EXECUTE_FIRST_MATCH", "EXECUTE_ALL_MATCH"]).optional(),
  },
  add_loop: {
    anchor: AnchorSchema,
    items: z.string().describe("Expression resolving to an array, e.g. ${node_1.output.data.items}"),
    loopType: z.enum(["FOR_EACH"]).optional(),
    name: z.string().optional(),
  },
  configure_loop: {
    loopId: z.string(),
    items: z.string().optional(),
    loopType: z.enum(["FOR_EACH"]).optional(),
  },
  add_branch: {
    routerId: z.string(),
    name: z.string(),
    isDefault: z.boolean().optional(),
    conditions: ConditionsSchema.optional(),
  },
  remove_branch: { routerId: z.string(), branchId: z.string() },
  rename_branch: { routerId: z.string(), branchId: z.string(), name: z.string() },
  set_branch_conditions: { routerId: z.string(), branchId: z.string(), conditions: ConditionsSchema },
  configure_router: { routerId: z.string(), executionType: z.enum(["EXECUTE_FIRST_MATCH", "EXECUTE_ALL_MATCH"]) },
  end_branch: {
    routerId: z.string(),
    branchId: z.string(),
    discardNodes: z.boolean().optional().describe("Required to end a branch that already contains nodes (they are deleted)"),
  },
  configure_node: {
    nodeId: z.string(),
    config: Config.describe("Fields per get_node_type configSchema; include connectionId for pieces that need a connection"),
    name: z.string().optional(),
  },
  delete_node: { nodeId: z.string() },
  move_node: { nodeId: z.string(), anchor: AnchorSchema },
  set_workflow_metadata: { name: z.string().optional(), description: z.string().optional() },
} as const;

export type OpName = keyof typeof OpShapes;
export const OP_NAMES = Object.keys(OpShapes) as OpName[];

const opVariant = <N extends OpName>(name: N) => z.object({ op: z.enum([name]), as: As, ...OpShapes[name] });

/**
 * What apply_operations exposes to the model: ONE flat object (no anyOf) whose `op` enum lists
 * every operation and whose other fields are the union of all operations' fields, all optional.
 * The engine re-validates each item against the strict per-operation OperationSchema.
 */
export const FlatOperationSchema = (() => {
  const fields: Record<string, z.ZodTypeAny> = {};
  const users: Record<string, string[]> = {};
  for (const [name, shape] of Object.entries(OpShapes) as [OpName, Record<string, z.ZodTypeAny>][]) {
    for (const [k, v] of Object.entries(shape)) {
      if (!fields[k]) fields[k] = v;
      (users[k] ??= []).push(name);
    }
  }
  const shape: Record<string, z.ZodTypeAny> = {
    op: z.enum(Object.keys(OpShapes) as [OpName, ...OpName[]]).describe("Which operation this item is"),
    as: As,
  };
  for (const [k, v] of Object.entries(fields)) {
    const base = (v as any).description as string | undefined;
    shape[k] = v.optional().describe(`${base ? base + " " : ""}(used by: ${users[k].join(", ")})`);
  }
  return z.object(shape);
})();

export const OperationSchema = z.union([
  opVariant("set_trigger"),
  opVariant("insert_node"),
  opVariant("add_router"),
  opVariant("add_loop"),
  opVariant("configure_loop"),
  opVariant("add_branch"),
  opVariant("remove_branch"),
  opVariant("rename_branch"),
  opVariant("set_branch_conditions"),
  opVariant("configure_router"),
  opVariant("end_branch"),
  opVariant("configure_node"),
  opVariant("delete_node"),
  opVariant("move_node"),
  opVariant("set_workflow_metadata"),
]);

/** What callers write (defaults optional). */
export type Operation = z.input<typeof OperationSchema>;
/** What the engine executes (defaults applied, config parsed). */
export type ParsedOperation = z.infer<typeof OperationSchema>;
export type Anchor = z.infer<typeof AnchorSchema>;
export type Conditions = z.infer<typeof ConditionsSchema>;
export type BranchInput = z.infer<typeof BranchInputSchema>;

export const OP_DESCRIPTIONS: Record<OpName, string> = {
  set_trigger: "Set the workflow trigger. Replaces the 'start' placeholder or swaps the existing trigger in place. A schedule trigger automatically adds a Data Fetcher step after it.",
  insert_node: "Insert one step (piece action, or built-in: prompt-generator-node, set-variable-node, wait-node) at an anchor. Edges, branch membership and layout are handled for you. For a code step use the piece action code.run_code (see get_node_type for its contract). Request-approval actions also add an Approval Router + merge (created keys approvalRouter, merge, approvalBranches: branch-approved / branch-rejected).",
  add_router: "Insert a router at an anchor: creates the router, its merge node and one edge per branch. Branch ids are assigned in the order given: conditional branches get branch-1, branch-2, …, the isDefault branch gets default (no branches given = [branch-1, default]). The result's created map lists them (\"branches\", or \"$r.branches\" with as: \"r\"), so the same batch can fill a branch right away with { inBlock: { blockId: \"$r\", branchId: \"branch-1\" } }.",
  add_loop: "Insert a FOR_EACH loop at an anchor: creates the loop, its loop_end and the body. Put steps in the body with anchor { inBlock: { blockId: <loopId> } }. Loops cannot be nested.",
  configure_loop: "Change a loop's items expression or type.",
  add_branch: "Add a branch to a router (it starts empty and joins the router's merge; a conditional branch goes before the default one). Returns its id as \"branch\" (e.g. branch-3) plus the router's branch ids in order as \"branches\"; with as: \"b\", later operations can pass branchId: \"$b\".",
  remove_branch: "Remove a router branch and every step inside it.",
  rename_branch: "Rename a router branch.",
  set_branch_conditions: "Set the conditions that select a router branch.",
  configure_router: "Set whether a router runs only the first matching branch or all matching branches.",
  end_branch: "Terminate a router branch (it no longer reaches the merge). Fails if the branch has steps unless discardNodes is true. At least one branch must still reach the merge.",
  configure_node: "Set configuration fields of a step (see get_node_type for the schema). Pass connectionId (an id from list_connections, e.g. \"20\") for pieces that need a connection.",
  delete_node: "Delete a step. Deleting a router/loop deletes its whole block; deleting an approval step also deletes its Approval Router.",
  move_node:
    "Move an existing step to a new anchor (same anchor forms as insert_node), keeping its id, name, config and connection; edges, branch membership and layout are recomputed for you (never pass positions). " +
    "A router or loop moves with its whole block (branches/body and merge/loop_end); an approval step moves with its Approval Router. " +
    "Cannot move: the trigger, end, a Data Fetcher, a merge/loop_end (move its router/loop), a branch end, an Approval Router on its own (move its approval step), " +
    "into itself (anchor inside the moved block: MOVE_INTO_ITSELF), or a loop into another loop's body (NESTED_LOOP). References are not rewritten: a step that would now read a later step's output fails validation (BAD_REFERENCE), so reorder dependent steps in the same batch.",
  set_workflow_metadata: "Rename the workflow or change its description.",
};

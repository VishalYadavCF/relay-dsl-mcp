export type ErrorCode =
  | "AMBIGUOUS_ANCHOR"
  | "UNKNOWN_NODE"
  | "UNKNOWN_NODE_TYPE"
  | "WRONG_OPERATION"
  | "INVALID_CONFIG"
  | "BAD_REFERENCE"
  | "NESTED_LOOP"
  | "END_BRANCH_IN_LOOP"
  | "LAST_CONTINUING_BRANCH"
  | "BRANCH_NOT_EMPTY"
  | "UNKNOWN_BRANCH"
  | "DUPLICATE_CONDITIONS"
  | "BLOCKED_CODE_PATTERN"
  | "PROTECTED_NODE"
  /** A node type the MCP deliberately does not offer (the canvas code node: use code.run_code). */
  | "UNSUPPORTED_NODE_TYPE"
  /** move_node on a node that cannot move on its own (trigger, end, merge/loop_end, branch end, Approval Router, Data Fetcher). */
  | "UNMOVABLE_NODE"
  /** move_node anchored to the moved node or inside the block being moved. */
  | "MOVE_INTO_ITSELF"
  | "INVALID_STRUCTURE"
  | "STORE_ERROR"
  | "INVALID_ARGS";

export interface ToolError {
  opIndex?: number;
  code: ErrorCode | string;
  message: string;
  hint: string;
  nodeId?: string;
}

export class OpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly hint: string,
    readonly nodeId?: string,
  ) {
    super(message);
  }
  toJSON(opIndex?: number): ToolError {
    return { ...(opIndex !== undefined && { opIndex }), code: this.code, message: this.message, hint: this.hint, ...(this.nodeId && { nodeId: this.nodeId }) };
  }
}

import { Workflow, WorkflowDsl } from "../dsl/types.js";

export const NAME_PREFIX = process.env.RELAY_NAME_PREFIX ?? "MCP_POC_CREATER";

export const withPrefix = (name: string) => (name.startsWith(NAME_PREFIX) ? name : `${NAME_PREFIX}_${name}`);

export interface WorkflowStore {
  get(id: string): Promise<Workflow>;
  save(wf: Workflow): Promise<unknown>;
  /** Saves a DSL exactly as given (baseline arm). Returns the backend's raw response. */
  saveRaw(id: string, dsl: WorkflowDsl): Promise<unknown>;
  create(name: string, description?: string, dsl?: WorkflowDsl): Promise<Workflow>;
  delete(id: string): Promise<void>;
}

export class StoreError extends Error {}

import { Workflow, WorkflowDsl } from "../dsl/types.js";

// Workflow names are saved exactly as the caller gives them. (An earlier POC prefixed every name with
// RELAY_NAME_PREFIX / "MCP_POC_CREATER"; workflows that already carry it keep it, nothing strips it.)

export interface WorkflowStore {
  get(id: string): Promise<Workflow>;
  save(wf: Workflow): Promise<unknown>;
  /** Saves a DSL exactly as given (baseline arm). Returns the backend's raw response. */
  saveRaw(id: string, dsl: WorkflowDsl): Promise<unknown>;
  create(name: string, description?: string, dsl?: WorkflowDsl): Promise<Workflow>;
  delete(id: string): Promise<void>;
}

export class StoreError extends Error {}

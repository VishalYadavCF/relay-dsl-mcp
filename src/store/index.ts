import { targetFromEnv } from "../wfcd.js";
import { ApiStore } from "./apiStore.js";
import { FileStore } from "./fileStore.js";
import { WorkflowStore } from "./store.js";

export * from "./store.js";
export { ApiStore, FileStore };


export function storeFromEnv(): WorkflowStore {
  const kind = process.env.RELAY_STORE ?? "file";
  if (kind === "api") {
    return new ApiStore(targetFromEnv());
  }
  return new FileStore(process.env.RELAY_FILE_DIR ?? ".data/workflows");
}

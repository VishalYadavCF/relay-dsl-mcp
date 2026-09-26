import { ApiStore } from "./apiStore.js";
import { FileStore } from "./fileStore.js";
import { WorkflowStore } from "./store.js";

export * from "./store.js";
export { ApiStore, FileStore };


export function storeFromEnv(): WorkflowStore {
  const kind = process.env.RELAY_STORE ?? "file";
  if (kind === "api") {
    return new ApiStore({
      baseUrl: process.env.RELAY_API_BASE_URL ?? "https://gamma.cashfree.com/workflowsvc",
      merchantId: process.env.RELAY_MERCHANT_ID ?? "66625",
      userId: process.env.RELAY_USER_ID ?? "66625",
    });
  }
  return new FileStore(process.env.RELAY_FILE_DIR ?? ".data/workflows");
}

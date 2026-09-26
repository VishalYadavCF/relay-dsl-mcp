import { Workflow, WorkflowDsl, emptyDsl } from "../dsl/types.js";
import { StoreError, WorkflowStore, withPrefix } from "./store.js";

interface ApiOpts {
  baseUrl: string;
  merchantId: string;
  userId: string;
}

interface WorkflowMetadataResponse {
  id: number | string;
  displayName?: string;
  description?: string;
  versionNumber?: number;
  status?: string;
  workflowUiDsl?: WorkflowDsl | Record<string, never>;
}

/**
 * Relay workflowsvc / WFCD (QA: https://gamma.cashfree.com/workflowsvc, OpenAPI at /v3/api-docs).
 * The merchant gateway's `/agents` maps to `/wfcd/v1/workflows` here. Auth is bypassed with
 * X-Merchant-Id / X-User-Id.
 */
export class ApiStore implements WorkflowStore {
  private readonly versions = new Map<string, number>();

  constructor(readonly opts: ApiOpts) {}

  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}/wfcd/v1/workflows${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-Id": this.opts.merchantId,
        "X-User-Id": this.opts.userId,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    }).catch((e) => {
      throw new StoreError(`${method} ${path || "/"} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
    });
    const text = await res.text();
    const json = text ? safeJson(text) : undefined;
    if (!res.ok) throw new StoreError(`${method} ${path || "/"} → HTTP ${res.status}: ${text.slice(0, 500)}`);
    return json as T;
  }

  async get(id: string): Promise<Workflow> {
    const d = await this.call<WorkflowMetadataResponse>("GET", `/${encodeURIComponent(id)}`);
    if (typeof d?.versionNumber === "number") this.versions.set(String(d.id ?? id), d.versionNumber);
    const displayName = d?.displayName ?? id;
    const dsl = d?.workflowUiDsl as WorkflowDsl | undefined;
    return {
      id: String(d?.id ?? id),
      displayName,
      description: d?.description ?? "",
      dsl: dsl && Array.isArray(dsl.nodes) && dsl.nodes.length ? dsl : emptyDsl(displayName, d?.description ?? ""),
    };
  }

  private async versionOf(id: string) {
    if (!this.versions.has(id)) await this.get(id);
    return this.versions.get(id);
  }

  private async put(id: string, dsl: WorkflowDsl) {
    const versionNumber = await this.versionOf(id);
    const res = await this.call("PUT", `/${encodeURIComponent(id)}`, { ...(versionNumber !== undefined && { versionNumber }), workflowUiDsl: dsl });
    if (typeof res?.versionNumber === "number") this.versions.set(id, res.versionNumber);
    return res;
  }

  async save(wf: Workflow) {
    const current = await this.call<WorkflowMetadataResponse>("GET", `/${encodeURIComponent(wf.id)}`).catch(() => undefined);
    if (typeof current?.versionNumber === "number") this.versions.set(wf.id, current.versionNumber);
    const res = await this.put(wf.id, wf.dsl);
    const wanted = withPrefix(wf.displayName);
    // WFCD rejects re-submitting the workflow's own name as a duplicate, so only rename on a real change.
    if (current?.displayName && current.displayName !== wanted) {
      await this.call("POST", `/${encodeURIComponent(wf.id)}/name`, { displayName: wanted, description: wf.description ?? "" });
    }
    return { versionNumber: res?.versionNumber, status: res?.status, validationErrors: res?.validationErrors ?? [] };
  }

  async saveRaw(id: string, dsl: WorkflowDsl) {
    return this.put(id, dsl);
  }

  async create(name: string, description = "", dsl?: WorkflowDsl): Promise<Workflow> {
    const displayName = withPrefix(name);
    const created = await this.call<WorkflowMetadataResponse>("POST", "", { displayName, description });
    if (created?.id === undefined) throw new StoreError(`POST /wfcd/v1/workflows returned no id: ${JSON.stringify(created).slice(0, 300)}`);
    const id = String(created.id);
    if (typeof created.versionNumber === "number") this.versions.set(id, created.versionNumber);
    const base = dsl ?? emptyDsl(displayName, description);
    const wf: Workflow = { id, displayName, description, dsl: { ...base, metadata: { ...(base.metadata ?? {}), displayName, description } } };
    await this.put(id, wf.dsl);
    return wf;
  }

  async delete(id: string) {
    await this.call("DELETE", `/${encodeURIComponent(id)}`);
  }
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

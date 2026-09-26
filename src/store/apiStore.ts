import { Workflow, WorkflowDsl, emptyDsl } from "../dsl/types.js";
import { StoreError, WorkflowStore, withPrefix } from "./store.js";

interface ApiOpts {
  baseUrl: string;
  merchantId: string;
  userId: string;
}

/** Relay workflowsvc (QA: https://gamma.cashfree.com/workflowsvc). Auth is bypassed with X-Merchant-Id / X-User-Id. */
export class ApiStore implements WorkflowStore {
  constructor(readonly opts: ApiOpts) {}

  private async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-Id": this.opts.merchantId,
        "X-User-Id": this.opts.userId,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    }).catch((e) => {
      throw new StoreError(`${method} ${path} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
    });
    const text = await res.text();
    const json = text ? safeJson(text) : undefined;
    if (!res.ok) throw new StoreError(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 500)}`);
    return json;
  }

  async get(id: string): Promise<Workflow> {
    const body: any = await this.call("GET", `/agents/${encodeURIComponent(id)}`);
    const d = body?.data && !body?.workflowUiDsl ? body.data : body;
    const displayName = d?.displayName ?? d?.workflowUiDsl?.metadata?.displayName ?? id;
    return {
      id: d?.id ?? id,
      displayName,
      description: d?.description ?? "",
      dsl: d?.workflowUiDsl && Array.isArray(d.workflowUiDsl.nodes) && d.workflowUiDsl.nodes.length ? d.workflowUiDsl : emptyDsl(displayName, d?.description ?? ""),
    };
  }

  async save(wf: Workflow) {
    const current: any = await this.call("GET", `/agents/${encodeURIComponent(wf.id)}`).catch(() => undefined);
    const currentName = (current?.data ?? current)?.displayName;
    const res = await this.call("PUT", `/agents/${encodeURIComponent(wf.id)}`, { workflowUiDsl: wf.dsl });
    const wanted = withPrefix(wf.displayName);
    if (currentName && currentName !== wanted) await this.call("POST", `/agents/${encodeURIComponent(wf.id)}/name`, { displayName: wanted });
    return res;
  }

  async saveRaw(id: string, dsl: WorkflowDsl) {
    return this.call("PUT", `/agents/${encodeURIComponent(id)}`, { workflowUiDsl: dsl });
  }

  async create(name: string, description = "", dsl?: WorkflowDsl): Promise<Workflow> {
    const displayName = withPrefix(name);
    const body: any = await this.call("POST", `/agents`, { displayName, description });
    const created = body?.data?.id ? body.data : body;
    if (!created?.id) throw new StoreError(`POST /agents returned no id: ${JSON.stringify(body).slice(0, 300)}`);
    const base = dsl ?? emptyDsl(displayName, description);
    const wf: Workflow = { id: String(created.id), displayName, description, dsl: { ...base, metadata: { ...(base.metadata ?? {}), displayName, description } } };
    await this.call("PUT", `/agents/${encodeURIComponent(wf.id)}`, { workflowUiDsl: wf.dsl });
    return wf;
  }

  async delete(id: string) {
    await this.call("DELETE", `/agents/${encodeURIComponent(id)}`);
  }
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

// Minimal client for the local hpoc agent platform (same headers/body shapes as
// ap-executor's ai-agent-v2 hpoc-client).

export const HPOC = {
  baseUrl: (process.env.HPOC_API_URL ?? "http://127.0.0.1:3000").replace(/\/$/, ""),
  callerSubject: process.env.HPOC_CALLER_SUBJECT ?? "svc:demo-client",
  namespace: process.env.HPOC_NAMESPACE ?? "demo",
  tenantRef: process.env.HPOC_TENANT_REF ?? "merchant-1",
  token: process.env.HPOC_API_TOKEN,
};

export async function hpoc<T = any>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${HPOC.baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-caller-subject": HPOC.callerSubject,
      "x-namespace": HPOC.namespace,
      "x-tenant-ref": HPOC.tenantRef,
      ...(HPOC.token && { authorization: `Bearer ${HPOC.token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`hpoc ${method} ${path} → ${res.status}: ${text.slice(0, 800)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export const MCP_SERVER_NAME = process.env.RELAY_MCP_NAME ?? "relay-dsl";
export const EVAL_POLICY = process.env.RELAY_EVAL_POLICY ?? "relay-dsl-eval";
export const MODEL = process.env.RELAY_EVAL_MODEL ?? "google/gemini-flash-latest";
export const TERMINAL = new Set(["completed", "failed", "cancelled", "dead_letter", "waiting"]);

export const toolRef = (tool: string) => `mcp__${MCP_SERVER_NAME}__${tool}`;

export interface RunSummary {
  runId: string;
  status: string;
  output: unknown;
  error: unknown;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  hpocToolCalls: number;
  hpocToolErrors: number;
  steps: number;
  modelCalls: number;
}

/** Runs a registered agent by name (preferred) or, for one-off experiments, an inline spec. */
export async function runAgent(agent: string | Record<string, unknown>, prompt: string, timeoutMs = 300_000): Promise<RunSummary> {
  const started = Date.now();
  const created =
    typeof agent === "string"
      ? await hpoc<{ runId: string }>("POST", `/v1/agents/${encodeURIComponent(agent)}/runs`, { input: { prompt } })
      : await hpoc<{ runId: string }>("POST", "/v1/runs", { agent, input: { prompt }, mode: "async", delivery: null });
  const runId = created.runId;
  let run: any;
  while (true) {
    run = await hpoc("GET", `/v1/runs/${runId}`);
    const status = run.status ?? run.run?.status;
    if (TERMINAL.has(status)) break;
    if (Date.now() - started > timeoutMs) {
      await hpoc("POST", `/v1/runs/${runId}/cancel`, {}).catch(() => undefined);
      run = { ...run, status: "timeout" };
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const latencyMs = Date.now() - started;
  const [inv, usage, steps] = await Promise.all([
    hpoc("GET", `/v1/runs/${runId}/tool-invocations`).catch(() => []),
    hpoc("GET", `/v1/runs/${runId}/usage`).catch(() => ({})),
    hpoc("GET", `/v1/runs/${runId}/steps`).catch(() => []),
  ]);
  const invList: any[] = Array.isArray(inv) ? inv : (inv.items ?? inv.toolInvocations ?? []);
  const usageRows: any[] = Array.isArray(usage) ? usage : (usage.byModel ?? usage.own ?? usage.models ?? []);
  const camel = (k: string) => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const sum = (k: string) => usageRows.reduce((t, r) => t + Number(r?.[camel(k)] ?? r?.[k] ?? 0), 0);
  const stepList: any[] = Array.isArray(steps) ? steps : (steps.items ?? steps.steps ?? []);
  return {
    runId,
    status: run.status ?? run.run?.status ?? "unknown",
    output: run.output ?? run.run?.output ?? null,
    error: run.error ?? run.run?.error ?? null,
    latencyMs,
    inputTokens: sum("input_tokens") || Number(run.input_tokens ?? run.inputTokens ?? 0),
    outputTokens: sum("output_tokens") || Number(run.output_tokens ?? run.outputTokens ?? 0),
    costMicros: Number(usage.ownCostMicros ?? usage.own_cost_micros ?? sum("cost_micros")) || 0,
    modelCalls: sum("calls"),
    hpocToolCalls: invList.length,
    hpocToolErrors: invList.filter((x) => x.error).length,
    steps: stepList.length,
  };
}

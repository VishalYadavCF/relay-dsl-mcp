// Thin read-only WFCD client for catalog-style lookups (trigger payloads, connections).
// Uses the same QA base URL / merchant headers as ApiStore, independent of RELAY_STORE.

const BASE = (process.env.RELAY_API_BASE_URL ?? "https://gamma.cashfree.com/workflowsvc").replace(/\/$/, "");
const HEADERS = {
  "X-Merchant-Id": process.env.RELAY_MERCHANT_ID ?? "66625",
  "X-User-Id": process.env.RELAY_USER_ID ?? "66625",
};

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(15_000) }).catch((e) => {
    throw new Error(`GET ${path} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** The example event payload a trigger emits — what `${<triggerNodeId>.output.<path>}` reads from. */
export async function triggerExamplePayload(eventId: string): Promise<unknown> {
  const body = await get<{ input_data?: unknown }>(`/wfcd/v1/triggers/events/${encodeURIComponent(eventId)}/example-payload`);
  return body?.input_data ?? body;
}

/** Active connections (credentials) for exactly one piece, e.g. "slack" — never mixed with other pieces. */
export async function connectionsFor(piece: string): Promise<{ id: number; name: string }[]> {
  const out: { id: number; name: string }[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = await get<{ items: any[]; totalPages: number }>(`/wfcd/v1/credentials?nodeName=${encodeURIComponent(piece)}&page=${page}&pageSize=100`);
    for (const c of body.items ?? []) if (c.nodeName === piece && (c.status === 1 || c.status === "ACTIVE")) out.push({ id: c.credentialId, name: c.displayName });
    if (page >= (body.totalPages ?? 1)) break;
  }
  return out;
}

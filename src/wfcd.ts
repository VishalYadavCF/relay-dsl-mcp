// Thin read-only WFCD client for catalog-style lookups (trigger payloads, connections).
// Bound to one merchant/user identity (the server's configured identity, see server.ts), shared by the tools and
// the live catalog so both always act as the same merchant.

export interface WfcdIdentity {
  baseUrl: string;
  merchantId: number;
  userId: number;
}

export interface WfcdClient {
  triggerExamplePayload(eventId: string): Promise<unknown>;
  connectionsFor(piece: string): Promise<{ id: number; name: string }[]>;
}

/** Authenticated GET against workflowsvc as the configured merchant/user; shared by the client and the live catalog. */
export function createWfcdGet(identity: WfcdIdentity) {
  const BASE = identity.baseUrl.replace(/\/$/, "");
  const HEADERS = { "X-Merchant-Id": String(identity.merchantId), "X-User-Id": String(identity.userId) };

  return async function get<T>(path: string): Promise<T> {
    const res = await fetch(`${BASE}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(15_000) }).catch((e) => {
      throw new Error(`GET ${path} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  };
}

export function createWfcdClient(identity: WfcdIdentity): WfcdClient {
  const get = createWfcdGet(identity);

  /** The example event payload a trigger emits — what `${<triggerNodeId>.output.<path>}` reads from. */
  async function triggerExamplePayload(eventId: string): Promise<unknown> {
    const body = await get<{ input_data?: unknown }>(`/wfcd/v1/triggers/events/${encodeURIComponent(eventId)}/example-payload`);
    return body?.input_data ?? body;
  }

  /** Active connections (credentials) for exactly one piece, e.g. "slack" — never mixed with other pieces. */
  async function connectionsFor(piece: string): Promise<{ id: number; name: string }[]> {
    const out: { id: number; name: string }[] = [];
    for (let page = 1; page <= 20; page++) {
      const body = await get<{ items: any[]; totalPages: number }>(`/wfcd/v1/credentials?nodeName=${encodeURIComponent(piece)}&page=${page}&pageSize=100`);
      for (const c of body.items ?? []) if (c.nodeName === piece && (c.status === 1 || c.status === "ACTIVE")) out.push({ id: c.credentialId, name: c.displayName });
      if (page >= (body.totalPages ?? 1)) break;
    }
    return out;
  }

  return { triggerExamplePayload, connectionsFor };
}

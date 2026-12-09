// Thin read-only WFCD client for catalog-style lookups (trigger payloads, connections).
// Bound to one merchant/user identity (the server's configured identity, see targetFromEnv), shared by the tools
// and the live catalog so both always act as the same merchant.

import { readFileSync } from "node:fs";
import type { WorkflowDsl } from "./dsl/types.js";

/**
 * Where relay calls go and as whom. Two modes:
 *  - direct (no bearerToken): baseUrl is workflowsvc itself; X-Merchant-Id / X-User-Id bypass its auth.
 *  - gateway (bearerToken set): baseUrl is the merchant gateway's relay root, which maps onto workflowsvc's
 *    /wfcd/v1 and exposes workflows as /agents. The token decides the merchant; merchantId/userId are labels only.
 */
export interface RelayTarget {
  baseUrl: string;
  merchantId: number | string;
  userId: number | string;
  bearerToken?: () => string;
  /** Sent on every call in both modes, e.g. a qa mirrord preview routing header. RELAY_EXTRA_HEADERS (JSON object). */
  extraHeaders?: Record<string, string>;
}

export interface WfcdIdentity extends RelayTarget {
  merchantId: number;
  userId: number;
}

export const SANDBOX_GATEWAY_URL = "https://sandbox.cashfree.com/merchantuiapisvc/merchant/relay/v1";

/**
 * The identity every tool call and catalog load acts as. RELAY_AUTH_TOKEN_FILE (re-read on every call, so a
 * refreshed token needs no restart) or RELAY_AUTH_TOKEN switches to gateway mode, defaulting to the sandbox gateway.
 */
export function targetFromEnv(env: NodeJS.ProcessEnv = process.env): WfcdIdentity {
  const tokenFile = env.RELAY_AUTH_TOKEN_FILE;
  const tokenValue = env.RELAY_AUTH_TOKEN;
  const bearerToken = tokenFile ? () => readToken(tokenFile) : tokenValue ? () => tokenValue.trim() : undefined;
  return {
    baseUrl: env.RELAY_API_BASE_URL ?? (bearerToken ? SANDBOX_GATEWAY_URL : "https://gamma.cashfree.com/workflowsvc"),
    merchantId: Number(env.RELAY_MERCHANT_ID ?? 66625),
    userId: Number(env.RELAY_USER_ID ?? 66625),
    ...(bearerToken && { bearerToken }),
    ...(env.RELAY_EXTRA_HEADERS && { extraHeaders: parseExtraHeaders(env.RELAY_EXTRA_HEADERS) }),
  };
}

/** RELAY_EXTRA_HEADERS: a JSON object of string header values, e.g. {"x-mirrord-rly-1237":"true"}. */
function parseExtraHeaders(raw: string): Record<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("RELAY_EXTRA_HEADERS must be a JSON object of header name to string value");
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

function readToken(file: string): string {
  const token = readFileSync(file, "utf8").trim();
  if (!token) throw new Error(`RELAY_AUTH_TOKEN_FILE ${file} is empty`);
  return token;
}

/** Maps a workflowsvc path (`/wfcd/v1/...`) onto the target's URL. */
export function relayUrl(target: RelayTarget, wfcdPath: string): string {
  const base = target.baseUrl.replace(/\/$/, "");
  if (!target.bearerToken) return `${base}${wfcdPath}`;
  const rest = wfcdPath.replace(/^\/wfcd\/v1(?=\/|\?|$)/, "").replace(/^\/workflows(?=\/|\?|$)/, "/agents");
  return `${base}${rest}`;
}

export function relayHeaders(target: RelayTarget): Record<string, string> {
  const extra = target.extraHeaders ?? {};
  if (target.bearerToken) return { ...extra, Authorization: `Bearer ${target.bearerToken()}` };
  return { ...extra, "X-Merchant-Id": String(target.merchantId), "X-User-Id": String(target.userId) };
}

/**
 * The gateway reports failures, an expired token included, as HTTP 200 with {"status":"ERROR","message":...}.
 * Only checked in gateway mode: workflowsvc's own bodies carry unrelated `status` fields.
 */
export function gatewayError(target: RelayTarget, body: unknown): string | undefined {
  if (!target.bearerToken || !body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const { status, message } = body as { status?: unknown; message?: unknown };
  if (typeof status !== "string" || status.toUpperCase() !== "ERROR") return undefined;
  const msg = String(message ?? "gateway error");
  return /unauthori[sz]ed/i.test(msg) ? `${msg} (merchant token missing or expired: refresh it)` : msg;
}

/** Body of workflowsvc's node test (POST /wfcd/v1/node-catalog/test-action/{workflowId}/{nodeId}). */
export interface TestActionBody {
  nodeName: string;
  actionName: string;
  pieceVersion: string;
  versionNumber: number;
  auth?: { mode: "connection"; connectionId: number };
  input: Record<string, unknown>;
}

/** workflowsvc's reply to a node test: { status, message, data: TestActionNodeResponse }. */
export interface TestActionResult {
  status?: string;
  message?: string;
  data?: {
    executionId?: number;
    taskId?: number;
    executionCallStatus?: string;
    pluginResponse?: { status?: string; output?: unknown; duration?: number } | null;
    error?: unknown;
    message?: string | null;
    asyncTask?: boolean;
  };
}

export interface WfcdClient {
  triggerExamplePayload(eventId: string): Promise<unknown>;
  connectionsFor(piece: string): Promise<{ id: string; name: string }[]>;
  /** The workflow as workflowsvc has it saved (latest version), which is what a node test runs. */
  savedWorkflow(workflowId: string): Promise<{ versionNumber?: number; workflowUiDsl?: WorkflowDsl }>;
  /** Runs one piece-action step on its own: the same node test as the builder's "Test step". */
  testAction(workflowId: string, nodeId: string, body: TestActionBody): Promise<TestActionResult>;
}

/** Authenticated GET against workflowsvc as the configured merchant/user; shared by the client and the live catalog. */
export function createWfcdGet(identity: RelayTarget) {
  return async function get<T>(path: string): Promise<T> {
    const res = await fetch(relayUrl(identity, path), { headers: relayHeaders(identity), signal: AbortSignal.timeout(15_000) }).catch((e) => {
      throw new Error(`GET ${path} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    const body = JSON.parse(text);
    const err = gatewayError(identity, body);
    if (err) throw new Error(`GET ${path} → ${err}`);
    return body as T;
  };
}

/** Authenticated POST against workflowsvc as the configured merchant/user. */
function createWfcdPost(identity: RelayTarget) {
  return async function post<T>(path: string, body: unknown, timeoutMs = 60_000): Promise<T> {
    const res = await fetch(relayUrl(identity, path), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...relayHeaders(identity) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => {
      throw new Error(`POST ${path} failed: ${e?.message ?? e} (is the QA network/VPN reachable?)`);
    });
    const text = await res.text();
    if (!res.ok) {
      // workflowsvc reports failures as RFC 7807 problems; its `detail` is the readable cause (e.g. the piece's own error).
      let problem: { title?: unknown; detail?: unknown } | undefined;
      try {
        problem = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      const reason = typeof problem?.detail === "string" ? `${problem.title ? `${problem.title}: ` : ""}${problem.detail}` : text.slice(0, 500);
      throw new Error(`POST ${path} → HTTP ${res.status}: ${reason}`);
    }
    const parsed = text ? JSON.parse(text) : undefined;
    const err = gatewayError(identity, parsed);
    if (err) throw new Error(`POST ${path} → ${err}`);
    return parsed as T;
  };
}

export function createWfcdClient(identity: WfcdIdentity): WfcdClient {
  const get = createWfcdGet(identity);
  const post = createWfcdPost(identity);

  /** The example event payload a trigger emits — what `${<triggerNodeId>.output.<path>}` reads from. */
  async function triggerExamplePayload(eventId: string): Promise<unknown> {
    const body = await get<{ input_data?: unknown }>(`/wfcd/v1/triggers/events/${encodeURIComponent(eventId)}/example-payload`);
    return body?.input_data ?? body;
  }

  /**
   * Active connections (credentials) for exactly one piece, e.g. "slack" — never mixed with other pieces.
   * Ids are returned as strings because that is what connectionId takes in configure_node / insert_node config.
   */
  async function connectionsFor(piece: string): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (let page = 1; page <= 20; page++) {
      const body = await get<{ items: any[]; totalPages: number }>(`/wfcd/v1/credentials?nodeName=${encodeURIComponent(piece)}&page=${page}&pageSize=100`);
      for (const c of body.items ?? []) if (c.nodeName === piece && (c.status === 1 || c.status === "ACTIVE")) out.push({ id: String(c.credentialId), name: c.displayName });
      if (page >= (body.totalPages ?? 1)) break;
    }
    return out;
  }

  async function savedWorkflow(workflowId: string) {
    return get<{ versionNumber?: number; workflowUiDsl?: WorkflowDsl }>(`/wfcd/v1/workflows/${encodeURIComponent(workflowId)}`);
  }

  async function testAction(workflowId: string, nodeId: string, body: TestActionBody) {
    return post<TestActionResult>(`/wfcd/v1/node-catalog/test-action/${encodeURIComponent(workflowId)}/${encodeURIComponent(nodeId)}`, body);
  }

  return { triggerExamplePayload, connectionsFor, savedWorkflow, testAction };
}

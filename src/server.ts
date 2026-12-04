import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { Catalog } from "./catalog/catalog.js";
import { LiveCatalogSource } from "./catalog/live.js";
import { registerTools } from "./mcp/tools.js";
import { WorkflowStore, storeFromEnv } from "./store/index.js";
import { WfcdIdentity, createWfcdClient, targetFromEnv } from "./wfcd.js";

export { targetFromEnv };

// No auth on /mcp: every request acts as ONE merchant. Either directly on a workflowsvc (RELAY_API_BASE_URL /
// RELAY_MERCHANT_ID / RELAY_USER_ID header bypass), or through the merchant gateway with that merchant's bearer token
// (RELAY_AUTH_TOKEN_FILE or RELAY_AUTH_TOKEN, sandbox gateway by default). Use a test merchant, never prod.

/** Production hosts the server refuses to act on, since anyone holding the connector URL acts as the merchant. */
const PROD_HOSTS = new Set(["merchant.cashfree.com", "api.cashfree.com", "www.cashfree.com"]);

function isProdLike(baseUrl: string) {
  let host = "";
  try {
    host = new URL(baseUrl).hostname;
  } catch {}
  return /prod/i.test(baseUrl) || PROD_HOSTS.has(host);
}

export function buildServer(store: WorkflowStore, catalog: Catalog, target: WfcdIdentity = targetFromEnv()) {
  const server = new McpServer({ name: "relay-dsl", version: "0.1.0" });
  registerTools(server, store, catalog, createWfcdClient(target));
  return server;
}

export interface AppOptions {
  /** Workflowsvc identity for the live catalog and the read-only lookups. Defaults to the environment. */
  target?: WfcdIdentity;
  /** When set, only `<pathPrefix>/mcp` serves MCP; every other path except /health is 404. */
  pathPrefix?: string;
}

/**
 * `catalog` pins a fixed catalog (tests). Without it, the triggers and piece actions are loaded live from
 * workflowsvc per request (cached for a TTL); there is no bundled fallback, so an unreachable catalog is
 * reported instead of silently serving a stale or partial list.
 */
export function buildApp(store: WorkflowStore = storeFromEnv(), catalog?: Catalog, opts: AppOptions = {}) {
  const target = opts.target ?? targetFromEnv();
  const live = new LiveCatalogSource();
  const app = express();

  app.get("/health", (_req, res) => {
    res.json({ ok: true, store: process.env.RELAY_STORE ?? "file" });
  });

  const prefix = opts.pathPrefix;
  if (prefix) {
    // Only paths under the secret prefix exist; the prefix is stripped before routing.
    app.use((req, res, next) => {
      if (req.url === prefix || req.url.startsWith(`${prefix}/`)) {
        req.url = req.url.slice(prefix.length) || "/";
        return next();
      }
      res.status(404).end();
    });
  }

  app.use(express.json({ limit: "5mb" }));
  // Stateless Streamable HTTP: a fresh server + transport per request, no sessions.
  app.post("/mcp", async (req, res) => {
    let cat: Catalog;
    try {
      cat = catalog ?? Catalog.withLive(await live.load(target));
    } catch (e) {
      if (!res.headersSent) {
        res.status(502).json({ jsonrpc: "2.0", error: { code: -32603, message: `Node catalog unavailable: ${String((e as Error).message)}` }, id: null });
      }
      return;
    }
    const server = buildServer(store, cat, target);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String((e as Error)?.message ?? e) }, id: null });
    }
  });
  const notAllowed = (_req: express.Request, res: express.Response) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
  return app;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3977);
  // No auth on /mcp: bind to loopback unless HOST is set deliberately.
  const host = process.env.HOST ?? "127.0.0.1";
  const target = targetFromEnv();
  if (isProdLike(target.baseUrl)) throw new Error("Refusing to run unauthenticated against a prod-looking URL");

  // Reachable beyond loopback (a container, a tunnel) means an unguessable path segment is required. MCP_SECRET
  // pins it so the connector URL survives restarts; otherwise a fresh one is generated per start.
  const exposed = !LOOPBACK.has(host);
  const secret = process.env.MCP_SECRET || (exposed ? randomBytes(24).toString("base64url") : "");
  if (secret && !/^[A-Za-z0-9_-]{24,}$/.test(secret)) throw new Error("MCP_SECRET must be at least 24 URL-safe characters");
  const pathPrefix = secret ? `/${secret}` : undefined;

  buildApp(storeFromEnv(), undefined, { target, pathPrefix }).listen(port, host, () => {
    const who = target.bearerToken ? "the bearer token's merchant" : `merchant ${target.merchantId}`;
    console.log(`relay-dsl MCP on ${host}:${port}, ${who} against ${target.baseUrl} (store=${process.env.RELAY_STORE ?? "file"}, live catalog)`);
    console.log(`Connector URL path${secret ? " (keep secret, use over the https tunnel)" : ""}: ${pathPrefix ?? ""}/mcp`);
  });
}

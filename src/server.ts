import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { Catalog } from "./catalog/catalog.js";
import { registerTools } from "./mcp/tools.js";
import { WorkflowStore, storeFromEnv } from "./store/index.js";

export function buildServer(store: WorkflowStore, catalog: Catalog) {
  const server = new McpServer({ name: "relay-dsl", version: "0.1.0" });
  registerTools(server, store, catalog);
  return server;
}

export function buildApp(store: WorkflowStore = storeFromEnv(), catalog = Catalog.default()) {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.get("/health", (_req, res) => {
    res.json({ ok: true, store: process.env.RELAY_STORE ?? "file" });
  });
  // Stateless Streamable HTTP: hpoc opens a fresh client per tool call, so no sessions are kept.
  app.post("/mcp", async (req, res) => {
    const server = buildServer(store, catalog);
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3977);
  // No auth on /mcp: bind to loopback unless HOST is set deliberately.
  const host = process.env.HOST ?? "127.0.0.1";
  buildApp().listen(port, host, () => {
    console.log(`relay-dsl MCP listening on http://${host}:${port}/mcp (store=${process.env.RELAY_STORE ?? "file"})`);
  });
}

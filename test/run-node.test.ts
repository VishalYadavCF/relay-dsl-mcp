import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { resolveReferences } from "../src/run/references.js";
import { buildServer } from "../src/server.js";
import { ApiStore, FileStore, WorkflowStore } from "../src/store/index.js";

afterEach(() => vi.unstubAllGlobals());

describe("resolveReferences", () => {
  const outputs = {
    node_1: { query: 'say "hi"', count: 3 },
    node_2: { data: { products: { nodes: [{ title: "Horizon Disc", price: 4999 }] } } },
  };

  it("a field that is exactly one reference keeps the value's type", () => {
    const r = resolveReferences({ title: "${node_2.output.data.products.nodes[0].title}", n: "${node_1.output.count}", all: "${node_2.output.data}" }, { outputs });
    expect(r).toEqual({ value: { title: "Horizon Disc", n: 3, all: outputs.node_2.data }, unresolved: [] });
  });

  it("fills a JSON template with escaped text and parses it", () => {
    const r = resolveReferences({ variables: '{"q": "${node_1.output.query}", "n": ${node_1.output.count}}' }, { outputs });
    expect(r.value).toEqual({ variables: { q: 'say "hi"', n: 3 } });
  });

  it("interpolates references inside plain text", () => {
    expect(resolveReferences("Found ${node_2.output.data.products.nodes[0].title} for ${node_1.output.count}", { outputs }).value).toBe("Found Horizon Disc for 3");
  });

  it("reads workflow variables", () => {
    expect(resolveReferences("${workflow.variables.shop}", { variables: { shop: "lab" } }).value).toBe("lab");
  });

  it("reports references with no data, including inherited properties, and leaves them as written", () => {
    const r = resolveReferences({ a: "${node_9.output.x}", b: "x ${node_1.output.constructor}", c: "${node_1.output.missing}" }, { outputs });
    expect(r.unresolved).toEqual(["${node_9.output.x}", "${node_1.output.constructor}", "${node_1.output.missing}"]);
    expect(r.value).toEqual({ a: "${node_9.output.x}", b: "x ${node_1.output.constructor}", c: "${node_1.output.missing}" });
  });
});

describe("run_node", () => {
  const target = { baseUrl: "http://wfcd.test/workflowsvc", merchantId: 1, userId: 1 };
  const saved = {
    id: 77,
    versionNumber: 4,
    workflowUiDsl: {
      nodes: [
        { id: "node_1", type: "trigger", position: { x: 0, y: 0 }, data: { id: "inbound-webhook" } },
        {
          id: "node_2",
          type: "action.node",
          position: { x: 0, y: 100 },
          data: { id: "shopify" },
          executionInfo: {
            plugin: { id: "shopify", name: "Shopify", version: "0.1.0" },
            actionName: "execute-graphql",
            auth: { connectionId: 223 },
            config: { query: "query ($q: String!) { products(query: $q) { nodes { title } } }", variables: '{"q": "${node_1.output.query}"}', connection: 223 },
          },
        },
        { id: "node_3", type: "prompt", position: { x: 0, y: 200 }, data: { id: "prompt-generator-node" } },
      ],
      edges: [],
    },
  };

  function stubRelay() {
    const posts: { url: string; headers: Record<string, string>; body: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      if ((init.method ?? "GET") === "GET" && url === "http://wfcd.test/workflowsvc/wfcd/v1/workflows/77") return new Response(JSON.stringify(saved), { status: 200 });
      if (init.method === "POST" && url === "http://wfcd.test/workflowsvc/wfcd/v1/node-catalog/test-action/77/node_2") {
        posts.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return new Response(
          JSON.stringify({ status: "success", message: "Node test executed successfully", data: { executionId: 9, executionCallStatus: "COMPLETED", pluginResponse: { status: "succeeded", output: { data: { products: { nodes: [{ title: "Horizon Disc" }] } } }, duration: 12 }, error: null, asyncTask: false } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });
    return posts;
  }

  async function call(store: WorkflowStore, args: Record<string, unknown>) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildServer(store, fixtureCatalog(), target).connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    const r: any = await c.callTool({ name: "run_node", arguments: args });
    await c.close();
    return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
  }

  it("runs the saved step with its references filled and returns its output", async () => {
    const posts = stubRelay();
    const r = await call(new ApiStore(target), { workflowId: "77", nodeId: "node_2", outputs: { node_1: { query: "necklace" } } });
    expect(r.isError).toBe(false);
    expect(r.body).toMatchObject({ ok: true, action: "shopify.execute-graphql", status: "COMPLETED", executionId: 9, durationMs: 12, output: { data: { products: { nodes: [{ title: "Horizon Disc" }] } } } });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers).toMatchObject({ "X-Merchant-Id": "1", "X-User-Id": "1" });
    expect(posts[0]!.body).toEqual({
      nodeName: "shopify",
      actionName: "execute-graphql",
      pieceVersion: "0.1.0",
      versionNumber: 4,
      auth: { mode: "connection", connectionId: 223 },
      input: { query: saved.workflowUiDsl.nodes[1]!.executionInfo!.config.query, variables: { q: "necklace" }, connection: 223 },
    });
  });

  it("input overrides a config field for this run", async () => {
    const posts = stubRelay();
    await call(new ApiStore(target), { workflowId: "77", nodeId: "node_2", input: { variables: '{"q": "ring"}' } });
    expect(posts[0]!.body.input.variables).toBe('{"q": "ring"}');
  });

  it("reports a failed step with workflowsvc's readable reason", async () => {
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      if ((init.method ?? "GET") === "GET") return new Response(JSON.stringify(saved), { status: 200 });
      const problem = { type: "/errors/execution-failed", title: "Piece Action Execution Failed", status: 500, detail: "Shopify GraphQL error: Field 'notAField' doesn't exist on type 'QueryRoot'", executionResult: { status: "failed" } };
      return new Response(JSON.stringify(problem), { status: 500 });
    });
    const r = await call(new ApiStore(target), { workflowId: "77", nodeId: "node_2", outputs: { node_1: { query: "x" } } });
    expect(r.isError).toBe(true);
    expect(r.body.errors[0]).toMatchObject({ code: "RUN_FAILED", message: "POST /wfcd/v1/node-catalog/test-action/77/node_2 → HTTP 500: Piece Action Execution Failed: Shopify GraphQL error: Field 'notAField' doesn't exist on type 'QueryRoot'" });
  });

  it("runs nothing when a reference has no sample data", async () => {
    const posts = stubRelay();
    const r = await call(new ApiStore(target), { workflowId: "77", nodeId: "node_2" });
    expect(r.isError).toBe(true);
    expect(r.body.errors[0]).toMatchObject({ code: "UNRESOLVED_REFERENCES" });
    expect(r.body.errors[0].hint).toContain("node_1");
    expect(posts).toHaveLength(0);
  });

  it("refuses steps that are not piece actions, and unknown steps", async () => {
    stubRelay();
    expect((await call(new ApiStore(target), { workflowId: "77", nodeId: "node_3" })).body.errors[0].code).toBe("NOT_RUNNABLE");
    expect((await call(new ApiStore(target), { workflowId: "77", nodeId: "node_8" })).body.errors[0].code).toBe("NODE_NOT_FOUND");
  });

  it("needs the API store: workflows in local files are not in Relay", async () => {
    const posts = stubRelay();
    const r = await call(new FileStore(mkdtempSync(join(tmpdir(), "relay-dsl-"))), { workflowId: "77", nodeId: "node_2", outputs: { node_1: { query: "x" } } });
    expect(r.body.errors[0].code).toBe("RUN_NEEDS_API_STORE");
    expect(posts).toHaveLength(0);
  });
});

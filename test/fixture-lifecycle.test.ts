import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";

let dir: string;
let store: FileStore;
let client: Client;
let server: ReturnType<typeof buildServer>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "relay-fixture-tools-"));
  store = new FileStore(dir);
  server = buildServer(store, fixtureCatalog(), {
    baseUrl: "http://localhost:8096/workflowsvc", merchantId: 1, userId: 1,
  });
  client = new Client({ name: "fixture-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function call(name: string, workflowId: string) {
  const result = await client.callTool({ name, arguments: { workflowId } });
  const content = result.content as Array<{ type: string; text: string }>;
  return { isError: !!result.isError, body: JSON.parse(content[0].text) };
}

describe("workflow fixture export and cleanup", () => {
  it("exports the saved DSL without modifying it", async () => {
    const workflow = await store.create("fixture");
    workflow.dsl.metadata = { displayName: "fixture", customField: "preserve-me" };
    await store.save(workflow);
    const exported = await call("export_workflow", workflow.id);
    expect(exported.isError).toBe(false);
    expect(exported.body).toMatchObject({ ok: true, workflowId: workflow.id });
    expect(exported.body.workflowUiDsl).toEqual(workflow.dsl);
    expect(await store.get(workflow.id)).toEqual(workflow);
  });

  it("deletes only the specified workflow", async () => {
    const disposable = await store.create("disposable");
    const other = await store.create("keep");
    expect((await call("delete_workflow", disposable.id)).body).toEqual({
      ok: true, workflowId: disposable.id, deleted: true,
    });
    await expect(store.get(disposable.id)).rejects.toThrow("not found");
    expect(await store.get(other.id)).toEqual(other);
  });

  it.each(["export_workflow", "delete_workflow"])("%s reports a missing workflow", async (tool) => {
    const result = await call(tool, "missing");
    expect(result.isError).toBe(true);
    expect(result.body.ok).toBe(false);
    expect(result.body.errors[0].code).toBe("STORE_ERROR");
  });

  it("advertises read-only export and destructive deletion correctly", async () => {
    const tools = (await client.listTools()).tools;
    expect(tools.find(t => t.name === "export_workflow")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.find(t => t.name === "delete_workflow")?.annotations).toMatchObject({ destructiveHint: true });
  });
});

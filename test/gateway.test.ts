import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiStore } from "../src/store/apiStore.js";
import { SANDBOX_GATEWAY_URL, createWfcdGet, relayHeaders, relayUrl, targetFromEnv } from "../src/wfcd.js";

const direct = { baseUrl: "http://x/workflowsvc", merchantId: 1, userId: 1 };
const gateway = { baseUrl: `${SANDBOX_GATEWAY_URL}/`, merchantId: 1, userId: 1, bearerToken: () => "tok" };
const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("targetFromEnv", () => {
  it("without a token stays in direct mode on the old default", () => {
    const t = targetFromEnv({});
    expect(t.baseUrl).toBe("https://gamma.cashfree.com/workflowsvc");
    expect(t.bearerToken).toBeUndefined();
  });

  it("a token switches to the sandbox gateway unless a base URL is given", () => {
    expect(targetFromEnv({ RELAY_AUTH_TOKEN: " tok\n" }).baseUrl).toBe(SANDBOX_GATEWAY_URL);
    expect(targetFromEnv({ RELAY_AUTH_TOKEN: "tok" }).bearerToken!()).toBe("tok");
    expect(targetFromEnv({ RELAY_AUTH_TOKEN: "tok", RELAY_API_BASE_URL: "https://g/relay" }).baseUrl).toBe("https://g/relay");
  });

  it("re-reads the token file on every call, so a refreshed token needs no restart", () => {
    const file = join(mkdtempSync(join(tmpdir(), "relay-tok-")), "token");
    writeFileSync(file, "first\n");
    const t = targetFromEnv({ RELAY_AUTH_TOKEN_FILE: file });
    expect(t.bearerToken!()).toBe("first");
    writeFileSync(file, "second");
    expect(t.bearerToken!()).toBe("second");
    writeFileSync(file, "  ");
    expect(() => t.bearerToken!()).toThrow(/empty/);
  });
});

describe("relayUrl / relayHeaders", () => {
  it("direct mode keeps workflowsvc paths and the header bypass", () => {
    expect(relayUrl(direct, "/wfcd/v1/workflows/7")).toBe("http://x/workflowsvc/wfcd/v1/workflows/7");
    expect(relayHeaders(direct)).toEqual({ "X-Merchant-Id": "1", "X-User-Id": "1" });
  });

  it("gateway mode drops /wfcd/v1, maps workflows to agents, and sends only the bearer token", () => {
    expect(relayUrl(gateway, "/wfcd/v1/workflows")).toBe(`${SANDBOX_GATEWAY_URL}/agents`);
    expect(relayUrl(gateway, "/wfcd/v1/workflows/7/name")).toBe(`${SANDBOX_GATEWAY_URL}/agents/7/name`);
    expect(relayUrl(gateway, "/wfcd/v1/credentials?nodeName=slack")).toBe(`${SANDBOX_GATEWAY_URL}/credentials?nodeName=slack`);
    expect(relayUrl(gateway, "/wfcd/v1/node-catalog/nodes/auth")).toBe(`${SANDBOX_GATEWAY_URL}/node-catalog/nodes/auth`);
    expect(relayHeaders(gateway)).toEqual({ Authorization: "Bearer tok" });
  });
});

describe("gateway soft errors (HTTP 200 with status ERROR)", () => {
  it("createWfcdGet rejects an unauthorized body with a refresh hint", async () => {
    vi.stubGlobal("fetch", async () => json({ status: "ERROR", message: "Unauthorized" }));
    await expect(createWfcdGet(gateway)("/wfcd/v1/triggers/categories")).rejects.toThrow(/expired: refresh it/);
  });

  it("ApiStore rejects it too, and sends the token to /agents", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      seen.push({ url, headers: init.headers });
      return json({ status: "ERROR", message: "Unauthorized" });
    });
    await expect(new ApiStore(gateway).get("7")).rejects.toThrow(/Unauthorized/);
    expect(seen[0].url).toBe(`${SANDBOX_GATEWAY_URL}/agents/7`);
    expect(seen[0].headers.Authorization).toBe("Bearer tok");
    expect(seen[0].headers["X-Merchant-Id"]).toBeUndefined();
  });

  it("a workflowsvc body with its own status field is not mistaken for a gateway error in direct mode", async () => {
    vi.stubGlobal("fetch", async () => json({ status: "ERROR", id: 7 }));
    await expect(createWfcdGet(direct)("/wfcd/v1/workflows/7")).resolves.toEqual({ status: "ERROR", id: 7 });
  });
});

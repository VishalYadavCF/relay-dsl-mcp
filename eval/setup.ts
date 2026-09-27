// Registers the relay-dsl MCP server in hpoc, approves the tools of the requested arms
// (default: A only — B's tools stay unregistered until you enable them), grants the tenant,
// and publishes a policy that denies DeepAgents' built-in tools so they don't skew arms.
//
//   npx tsx eval/setup.ts            # arm A tools
//   npx tsx eval/setup.ts A B        # also arm B tools
//   npx tsx eval/setup.ts baseline

import { ARM_TOOLS } from "../src/mcp/tools.js";
import { ARM_AGENTS, armDescription, armSpec } from "./agents.js";
import { EVAL_POLICY, HPOC, MCP_SERVER_NAME, hpoc } from "./hpoc.js";

const MCP_URL = process.env.RELAY_MCP_URL ?? "http://127.0.0.1:3977/mcp";
const DEEPAGENTS_BUILTINS = ["write_todos", "ls", "read_file", "write_file", "edit_file", "glob", "grep", "execute", "task"];

type Arm = keyof typeof ARM_TOOLS;
const arms = (process.argv.slice(2).length ? process.argv.slice(2) : ["A"]) as Arm[];
for (const a of arms) if (!ARM_TOOLS[a]) throw new Error(`Unknown arm ${a}; use A, B or baseline`);

const health = await fetch(MCP_URL.replace(/\/mcp$/, "/health")).catch(() => undefined);
if (!health?.ok) throw new Error(`relay-dsl MCP server is not reachable at ${MCP_URL} — start it with: RELAY_CALL_LOG=.data/calls.jsonl npm start`);

const list = await hpoc("GET", "/v1/mcp/servers");
const servers: any[] = Array.isArray(list) ? list : (list.servers ?? []);
let server = servers.find((s) => s.name === MCP_SERVER_NAME);
if (!server) {
  server = await hpoc("POST", "/v1/mcp/servers", { name: MCP_SERVER_NAME, endpointUrl: MCP_URL, protocolRevision: "2025-06-18", residency: "internal" });
  server = server.server ?? server;
  console.log(`registered MCP server ${MCP_SERVER_NAME} (${server.id})`);
} else console.log(`MCP server ${MCP_SERVER_NAME} already registered (${server.id})`);

const refreshed = await hpoc("POST", `/v1/mcp/servers/${server.id}/refresh`, {});
const discovered: { name: string; definitionHash: string; status: string; approved: boolean }[] = Array.isArray(refreshed) ? refreshed : (refreshed.tools ?? []);
const wanted = new Set(arms.flatMap((a) => ARM_TOOLS[a]));
for (const t of discovered) {
  if (!wanted.has(t.name)) continue;
  if (t.approved) {
    console.log(`  = ${t.name} (unchanged, already approved)`);
    continue;
  }
  await hpoc("POST", `/v1/mcp/servers/${server.id}/tools/approve`, { toolName: t.name, definitionHash: t.definitionHash });
  console.log(`  + approved ${t.name} (${t.status})`);
}
const missing = [...wanted].filter((w) => !discovered.some((d) => d.name === w));
if (missing.length) throw new Error(`server did not advertise: ${missing.join(", ")}`);

await hpoc("POST", `/v1/mcp/servers/${server.id}/approvals`, { tenantRef: HPOC.tenantRef }).catch((e) => console.log(`  tenant approval: ${e.message.slice(0, 160)}`));

const published: any = await hpoc("POST", "/v1/policies", { ref: EVAL_POLICY, owner: HPOC.callerSubject, document: { tools: { allow: null, deny: DEEPAGENTS_BUILTINS } } });
const version = published.version ?? published.policy?.version ?? published.data?.version;
if (!version) throw new Error(`policy publish returned no version: ${JSON.stringify(published).slice(0, 300)}`);
await hpoc("POST", `/v1/policies/${EVAL_POLICY}/versions/${version}/approve`, {}).catch((e) => {
  if (!/already/i.test(e.message)) throw e;
});
console.log(`policy ${EVAL_POLICY}@${version} approved (denies ${DEEPAGENTS_BUILTINS.join(", ")})`);
// Register (or publish a new version of) one agent per arm, exposed as an A2A peer for discovery.
for (const arm of arms) {
  const name = ARM_AGENTS[arm];
  const spec = armSpec(arm);
  const existing = await hpoc("GET", `/v1/agents/${name}`).catch(() => undefined);
  const res: any = existing
    ? await hpoc("PUT", `/v1/agents/${name}`, { agent: spec, exposeAsPeer: true })
    : await hpoc("POST", "/v1/agents", { name, owner: HPOC.callerSubject, description: armDescription(arm), agent: spec, exposeAsPeer: true });
  console.log(`agent ${name}: ${existing ? "updated" : "registered"} → version ${res.version ?? res.versionNumber ?? res.agentVersion?.version ?? JSON.stringify(res).slice(0, 120)}`);
}
console.log(`ready for arms: ${arms.join(", ")}`);

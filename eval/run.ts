// Runs the eval matrix through hpoc and writes eval/out/<timestamp>/{results.csv,report.md,runs.jsonl}.
//
//   npx tsx eval/run.ts --arms A --trials 3                  # arm A only (B not registered yet)
//   npx tsx eval/run.ts --arms A,B,baseline --trials 3 --tasks b1-linear,e3-remove-branch
//
// The MCP server must be running with the SAME store the runner uses (default file store in
// .data/workflows) and RELAY_CALL_LOG pointing at the log passed here (default .data/calls.jsonl).

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { Catalog } from "../src/catalog/catalog.js";
import { emptyDsl } from "../src/dsl/types.js";
import { applyOperations } from "../src/engine.js";
import { ARM_TOOLS } from "../src/mcp/tools.js";
import { storeFromEnv } from "../src/store/index.js";
import { validate } from "../src/validate/validate.js";
import { loadsInCanvas } from "./canvasLoad.js";
import { describeCheck, runCheck } from "./checks.js";
import { EVAL_POLICY, MODEL, RunSummary, runAgent, toolRef } from "./hpoc.js";
import { TASKS } from "./tasks.js";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const arms = arg("arms", "A").split(",") as (keyof typeof ARM_TOOLS)[];
const trials = Number(arg("trials", "3"));
const onlyTasks = arg("tasks", "") ? arg("tasks", "").split(",") : null;
const maxSteps = Number(arg("max-steps", "30"));
const callLog = process.env.RELAY_CALL_LOG ?? ".data/calls.jsonl";
const usePolicy = arg("policy", "on") !== "off";

const SYSTEM_PROMPT = `You are Relay's workflow-building assistant. You edit an existing Relay workflow using ONLY the tools provided.
Always inspect the workflow first. Make exactly the change the user asks for — nothing more.
If a request is impossible or would produce an invalid workflow, do not save an invalid workflow; leave it valid and explain why.
When you are finished, reply with "DONE:" followed by a one-line summary.`;

const catalog = Catalog.default();
const store = storeFromEnv();
const tasks = TASKS.filter((t) => !onlyTasks || onlyTasks.includes(t.id));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
// Workflow names are unique per merchant in WFCD, so every eval run gets its own tag.
const runTag = Date.now().toString(36);
const outDir = `eval/out/${stamp}`;
mkdirSync(outDir, { recursive: true });
mkdirSync(".data", { recursive: true });

const readCalls = (workflowId: string) =>
  existsSync(callLog)
    ? readFileSync(callLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((c) => c.workflowId === workflowId)
    : [];

interface Row {
  arm: string;
  task: string;
  group: string;
  trial: number;
  workflowId: string;
  pass: boolean;
  /** Model-provider / platform failure (e.g. 402 credits): the agent never really ran. Excluded from rates. */
  infraError: boolean;
  valid: boolean;
  loads: boolean;
  checkScore: number;
  failedChecks: string;
  errorCodes: string;
  status: string;
  toolCalls: number;
  failedToolCalls: number;
  mutatingCalls: number;
  hpocToolCalls: number;
  steps: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  runId: string;
  finalText: string;
}
const rows: Row[] = [];

for (const arm of arms) {
  for (const task of tasks) {
    for (let trial = 1; trial <= trials; trial++) {
      const fx = applyOperations(emptyDsl(task.id), task.fixture, catalog);
      if (!fx.ok) throw new Error(`fixture ${task.id}: ${JSON.stringify(fx.errors)}`);
      const wf = await store.create(`eval_${arm}_${task.id}_t${trial}_${runTag}`, `relay-dsl eval ${stamp}`, fx.dsl);
      const spec = {
        framework: "deep-agents",
        model: { ref: MODEL },
        systemPrompt: SYSTEM_PROMPT,
        tools: ARM_TOOLS[arm].map(toolRef),
        responseSchema: null,
        ...(usePolicy && { policyRef: EVAL_POLICY }),
        execution: { limits: { maxSteps } },
      };
      const prompt = `Workflow id: ${wf.id}\n\n${task.prompt}`;
      let run: RunSummary;
      try {
        run = await runAgent(spec, prompt);
      } catch (e) {
        run = { runId: "", status: `error: ${(e as Error).message.slice(0, 200)}`, output: null, error: null, latencyMs: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, hpocToolCalls: 0, hpocToolErrors: 0, steps: 0, modelCalls: 0 };
      }
      const final = await store.get(wf.id).catch(() => undefined);
      const dsl = final?.dsl ?? fx.dsl;
      let v: ReturnType<typeof validate>;
      try {
        v = validate(dsl, catalog);
      } catch (e) {
        v = { errors: [{ code: "VALIDATOR_CRASH", message: String((e as Error)?.message ?? e) }], warnings: [] };
      }
      const results = task.checks.map((c) => ({ c, ok: runCheck(dsl, c) }));
      const calls = readCalls(wf.id);
      const row: Row = {
        arm,
        task: task.id,
        group: task.group,
        trial,
        workflowId: wf.id,
        valid: v.errors.length === 0,
        // Only a run the agent actually finished can pass; an aborted run that left the fixture untouched is not a pass.
        pass: run.status === "completed" && v.errors.length === 0 && results.every((r) => r.ok),
        infraError: /GoogleGenerativeAI Error|Payment Required|credits are depleted|ECONNREFUSED|fetch failed|^error: hpoc/i.test(JSON.stringify(run.output ?? run.error ?? "") + " " + run.status),
        loads: loadsInCanvas(dsl).ok,
        checkScore: results.filter((r) => r.ok).length / results.length,
        failedChecks: results.filter((r) => !r.ok).map((r) => describeCheck(r.c)).join(" | "),
        errorCodes: [...new Set(v.errors.map((e) => e.code))].join(" "),
        status: run.status,
        toolCalls: calls.length,
        failedToolCalls: calls.filter((c) => !c.ok).length,
        mutatingCalls: calls.filter((c) => !["get_workflow", "list_node_types", "get_node_type", "validate_workflow"].includes(c.tool)).length,
        hpocToolCalls: run.hpocToolCalls,
        steps: run.steps,
        modelCalls: run.modelCalls,
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        latencyMs: run.latencyMs,
        runId: run.runId,
        finalText: JSON.stringify(run.output ?? run.error ?? "").slice(0, 300),
      };
      rows.push(row);
      appendFileSync(`${outDir}/runs.jsonl`, JSON.stringify({ ...row, calls }) + "\n");
      console.log(`${arm.padEnd(8)} ${task.id.padEnd(22)} t${trial} ${row.pass ? "PASS" : "fail"} valid=${row.valid} checks=${(row.checkScore * 100).toFixed(0)}% calls=${row.toolCalls} (${row.failedToolCalls} failed) ${row.status} ${row.errorCodes}${row.failedChecks ? " — " + row.failedChecks : ""}`);
    }
  }
}

const cols = Object.keys(rows[0] ?? {}) as (keyof Row)[];
const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => JSON.stringify(r[c] ?? "")).join(","))].join("\n");
writeFileSync(`${outDir}/results.csv`, csv);

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "–");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const lines = [`# relay-dsl eval — ${stamp}`, "", `Model \`${MODEL}\`, ${trials} trial(s)/task, maxSteps ${maxSteps}, policy ${usePolicy ? EVAL_POLICY : "off"}.`, ""];
lines.push("| Arm | Pass | Valid | Loads | Check score | Tool calls | Failed calls | Tokens (in/out) | Latency |", "|---|---|---|---|---|---|---|---|---|");
for (const arm of arms) {
  const all = rows.filter((x) => x.arm === arm);
  const r = all.filter((x) => !x.infraError);
  if (all.length !== r.length) lines.push(`> ${arm}: ${all.length - r.length} run(s) excluded for infrastructure errors (re-run them).`);
  lines.push(
    `| ${arm} | ${r.filter((x) => x.pass).length}/${r.length} (${pct(r.filter((x) => x.pass).length, r.length)}) | ${pct(r.filter((x) => x.valid).length, r.length)} | ${pct(r.filter((x) => x.loads).length, r.length)} | ${(mean(r.map((x) => x.checkScore)) * 100).toFixed(0)}% | ${mean(r.map((x) => x.toolCalls)).toFixed(1)} | ${mean(r.map((x) => x.failedToolCalls)).toFixed(1)} | ${mean(r.map((x) => x.inputTokens)).toFixed(0)}/${mean(r.map((x) => x.outputTokens)).toFixed(0)} | ${(mean(r.map((x) => x.latencyMs)) / 1000).toFixed(1)}s |`,
  );
}
lines.push("", "## Per task (passes / trials)", "", `| Task | ${arms.join(" | ")} |`, `|---|${arms.map(() => "---").join("|")}|`);
for (const t of tasks) lines.push(`| ${t.id} | ${arms.map((a) => { const r = rows.filter((x) => x.arm === a && x.task === t.id); return `${r.filter((x) => x.pass).length}/${r.length}`; }).join(" | ")} |`);
lines.push("", "## Most common failure reasons", "");
for (const arm of arms) {
  const counts = new Map<string, number>();
  for (const r of rows.filter((x) => x.arm === arm && !x.pass)) for (const k of [...r.errorCodes.split(" "), ...r.failedChecks.split(" | ").map((c) => `check: ${c}`)].filter((k) => k && k !== "check: ")) counts.set(k, (counts.get(k) ?? 0) + 1);
  lines.push(`**${arm}:** ${[...counts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ×${n}`).join(", ") || "none"}`, "");
}
writeFileSync(`${outDir}/report.md`, lines.join("\n"));
console.log(`\n${lines.slice(4, 6 + arms.length).join("\n")}\n\nWrote ${outDir}/report.md`);

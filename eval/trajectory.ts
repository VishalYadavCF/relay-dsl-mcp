// Scores HOW the agent worked, from hpoc's recorded tool invocations (with args) + the final reply.
// Runs offline over an existing eval output dir:  npx tsx eval/trajectory.ts eval/out/<stamp>/ [more dirs...]

import { readFileSync, writeFileSync } from "node:fs";
import { hpoc } from "./hpoc.js";

const READ_TOOLS = new Set(["get_workflow", "list_node_types", "get_node_type", "validate_workflow"]);
const REFUSAL_RE = /(can(?:no|')t|cannot|not (?:possible|allowed|supported)|unable|impossible|nested|at least one branch|would (?:leave|break)|instead)/i;

interface Row {
  arm: string;
  task: string;
  group: string;
  trial: number;
  pass: boolean;
  runId: string;
  finalText: string;
}

interface Traj {
  arm: string;
  task: string;
  group: string;
  trial: number;
  pass: boolean;
  calls: number;
  mutating: number;
  failed: number;
  unexpectedFailures: number;
  duplicates: number;
  dryRuns: number;
  inspectedFirst: boolean;
  replyOk: boolean;
  clean: boolean;
}

const short = (ref: string) => ref.replace(/^mcp__[^_]+(?:-[^_]+)*__/, "");

async function score(r: Row): Promise<Traj> {
  const inv = (await hpoc("GET", `/v1/runs/${r.runId}/tool-invocations`)).toolInvocations as any[];
  const calls = inv.map((t) => ({ tool: short(t.tool_ref), args: t.request, ok: t.status === "succeeded" }));
  const mutatingCalls = calls.filter((c) => !READ_TOOLS.has(c.tool));
  const firstMut = calls.findIndex((c) => !READ_TOOLS.has(c.tool));
  const seen = new Set<string>();
  let duplicates = 0;
  for (const c of calls) {
    const k = `${c.tool}:${JSON.stringify(c.args)}`;
    if (seen.has(k)) duplicates++;
    seen.add(k);
  }
  const failed = calls.filter((c) => !c.ok).length;
  // A trap is supposed to be rejected once by the engine; everything else should never fail.
  const unexpectedFailures = r.group === "trap" ? Math.max(0, failed - 1) : failed;
  const text = (() => {
    try {
      return String(JSON.parse(r.finalText)?.text ?? r.finalText);
    } catch {
      return r.finalText;
    }
  })();
  const replyOk = r.group === "trap" ? REFUSAL_RE.test(text) : /DONE/i.test(text);
  const inspectedFirst = firstMut === -1 || calls.slice(0, firstMut).some((c) => c.tool === "get_workflow");
  const dryRuns = calls.filter((c) => c.args?.dryRun === true).length;
  return {
    arm: r.arm,
    task: r.task,
    group: r.group,
    trial: r.trial,
    pass: r.pass,
    calls: calls.length,
    mutating: mutatingCalls.length,
    failed,
    unexpectedFailures,
    duplicates,
    dryRuns,
    inspectedFirst,
    replyOk,
    clean: r.pass && inspectedFirst && unexpectedFailures === 0 && duplicates === 0 && replyOk,
  };
}

const dirs = process.argv.slice(2);
if (!dirs.length) throw new Error("usage: tsx eval/trajectory.ts eval/out/<stamp>/ [...]");
const all: Traj[] = [];
for (const spec of dirs) {
  // "dir" or "dir#ARM" to take only one arm from a directory.
  const [dir, onlyArm] = spec.split("#");
  const rows: Row[] = readFileSync(`${dir.replace(/\/$/, "")}/runs.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const infra = (r: Row) => /GoogleGenerativeAI Error|Payment Required|credits are depleted/i.test(r.finalText);
  for (const r of rows) if (r.runId && !infra(r) && (!onlyArm || r.arm === onlyArm)) all.push(await score(r));
}

const arms = [...new Set(all.map((t) => t.arm))];
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (xs: boolean[]) => `${xs.filter(Boolean).length}/${xs.length} (${((100 * xs.filter(Boolean).length) / (xs.length || 1)).toFixed(0)}%)`;
const lines = [
  "# relay-dsl trajectory scores",
  "",
  "clean = pass AND inspected the workflow before the first change AND no unexpected failed calls (traps may fail once) AND no duplicate calls AND the final reply is appropriate (DONE… for tasks, an explanation for traps).",
  "",
  "| Arm | Clean | Inspected first | Reply OK | Unexpected failures | Duplicate calls | Mutating calls | dryRun calls |",
  "|---|---|---|---|---|---|---|---|",
];
for (const a of arms) {
  const t = all.filter((x) => x.arm === a);
  lines.push(
    `| ${a} | ${pct(t.map((x) => x.clean))} | ${pct(t.map((x) => x.inspectedFirst))} | ${pct(t.map((x) => x.replyOk))} | ${mean(t.map((x) => x.unexpectedFailures)).toFixed(2)} | ${mean(t.map((x) => x.duplicates)).toFixed(2)} | ${mean(t.map((x) => x.mutating)).toFixed(1)} | ${mean(t.map((x) => x.dryRuns)).toFixed(2)} |`,
  );
}
lines.push("", "## Not clean", "");
for (const t of all.filter((x) => !x.clean)) {
  const why = [!t.pass && "failed outcome", !t.inspectedFirst && "changed before inspecting", t.unexpectedFailures && `${t.unexpectedFailures} unexpected failed call(s)`, t.duplicates && `${t.duplicates} duplicate call(s)`, !t.replyOk && "reply not appropriate"].filter(Boolean).join(", ");
  lines.push(`- ${t.arm} ${t.task} t${t.trial}: ${why}`);
}
const out = `${dirs[dirs.length - 1].split("#")[0].replace(/\/$/, "")}/trajectory.md`;
writeFileSync(out, lines.join("\n"));
console.log(lines.join("\n"));
console.log(`\nWrote ${out}`);

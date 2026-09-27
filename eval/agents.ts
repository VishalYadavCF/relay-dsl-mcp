// One registered hpoc agent per arm. The spec lives in hpoc's registry (versioned, admission-checked,
// exposed as an A2A peer); runs reference the agent by name and pass only the prompt.

import { ARM_TOOLS } from "../src/mcp/tools.js";
import { EVAL_POLICY, MODEL, toolRef } from "./hpoc.js";

export type Arm = keyof typeof ARM_TOOLS;

export const ARM_AGENTS: Record<Arm, string> = {
  A: "relay-dsl-arm-a",
  B: "relay-dsl-arm-b",
  baseline: "relay-dsl-arm-baseline",
};

const DESCRIPTIONS: Record<Arm, string> = {
  A: "Builds and edits Relay workflows with deterministic operations, applied as one atomic batch (relay-dsl apply_operations).",
  B: "Builds and edits Relay workflows with deterministic operations, one tool per operation (relay-dsl per-op tools).",
  baseline: "Builds and edits Relay workflows by writing the full workflow DSL itself (relay-dsl put_workflow_dsl).",
};

/** Tools a registered agent gets on top of its arm's eval tool set. */
const EXTRA_TOOLS: Partial<Record<Arm, string[]>> = { A: ["create_workflow"] };

export const SYSTEM_PROMPT = `You are Relay's workflow-building assistant. You build and edit Relay workflows using ONLY the tools provided.
If the user message names a workflow id, work on that workflow. If earlier turns of this conversation built or edited a workflow, a follow-up request is about THAT workflow — reuse its id and do not create a new one. Only create a new workflow (create_workflow, if available) when the user clearly asks for a new one and none is in context.
Always inspect the workflow first. Make exactly the change the user asks for — nothing more.
If a request is impossible or would produce an invalid workflow, do not save an invalid workflow; leave it valid and explain why.
When you are finished, reply with "DONE:" followed by a one-line summary that always includes the workflow id, e.g. "DONE: (workflow 19940) added a prompt step before the call."`;

export const MAX_STEPS = 300;

export function armSpec(arm: Arm) {
  return {
    framework: "deep-agents",
    model: { ref: MODEL },
    systemPrompt: SYSTEM_PROMPT,
    tools: [...(EXTRA_TOOLS[arm] ?? []), ...ARM_TOOLS[arm]].map(toolRef),
    responseSchema: null,
    policyRef: EVAL_POLICY,
    execution: { limits: { maxSteps: MAX_STEPS } },
    // Chat-style drafter: each turn on a thread sees the thread's recent delivered messages.
    thread: { history: "transcript", maxMessages: 20, maxChars: 8000 },
  };
}

export const armDescription = (arm: Arm) => DESCRIPTIONS[arm];

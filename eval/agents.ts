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

export const SYSTEM_PROMPT = `You are Relay's workflow-building assistant. You edit an existing Relay workflow using ONLY the tools provided.
The user message names the workflow id to work on.
Always inspect the workflow first. Make exactly the change the user asks for — nothing more.
If a request is impossible or would produce an invalid workflow, do not save an invalid workflow; leave it valid and explain why.
When you are finished, reply with "DONE:" followed by a one-line summary.`;

export const MAX_STEPS = 30;

export function armSpec(arm: Arm) {
  return {
    framework: "deep-agents",
    model: { ref: MODEL },
    systemPrompt: SYSTEM_PROMPT,
    tools: ARM_TOOLS[arm].map(toolRef),
    responseSchema: null,
    policyRef: EVAL_POLICY,
    execution: { limits: { maxSteps: MAX_STEPS } },
  };
}

export const armDescription = (arm: Arm) => DESCRIPTIONS[arm];

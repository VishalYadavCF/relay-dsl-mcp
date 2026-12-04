# Relay DSL MCP: deterministic workflow-editing tools (experiment design)

- **Date:** 2026-09-26
- **Status:** Draft for review
- **Author:** Vishal Yadav

## 1. Summary

Today the Relay MCP gives an agent one tool: send a complete workflow DSL, and it gets saved with `PUT`. The canvas, though, does a lot of wiring automatically: merge nodes, approval routers, loop ends, branch handles, parent markers, delete cascades and layout. An LLM writing raw DSL has to reproduce all of that by hand, and it gets it wrong often enough to produce malformed workflows.

This experiment builds a new MCP server, `relay-dsl-mcp`. The agent describes **what** it wants (for example, "insert a Gmail step in branch 2", "add a loop over these items" or "delete this router"), and a pure TypeScript engine does the wiring exactly as the canvas would.

We then run one fixed set of tasks through the hpoc agent harness with three tool setups and compare accuracy and cost:

- **A:** one batched tool, `apply_operations`
- **B:** one tool per operation
- **Baseline:** today's raw-DSL `PUT`

## 2. Background and problem

Relay (repo `commonwebapp`, package `workflow-builder`) stores a workflow as:

```
workflowUiDsl = { version, metadata: { displayName, description }, nodes, edges }
```

It also has a top-level `chatSessionRoomId`, which must be kept on every save. The canvas saves with `PUT /agents/:id { workflowUiDsl }`. A PUT does **not** create a version; versions come from a separate API.

The canvas uses reactflow 11 (wrapped by `@cashfree-intl/workflow`). Every change goes through `src/hooks/useWorkflow/index.ts`, which holds all the node and edge updates, is tied to React, and is roughly 2.7k lines. That hook adds side effects the raw DSL author has to reproduce:

| Canvas action | What else it changes |
|---|---|
| Insert a router | Adds a merge node (`_ownerRouterId`), one edge per branch with `sourceHandle: <router>-output-<branchId>` and `data.branchLabel`, and an edge from the merge to the next node |
| Insert a request-approval node | Adds an "Approval Router" with Approved and Rejected branches, conditions on `${<node>.output.response.body.decision}`, and its merge |
| Set a schedule trigger | Adds a Data Fetcher node. Switching away from schedule removes it |
| End a branch | Adds `end_N`, which stores `_mergeNodeId` |
| Place a node in a branch or loop | Sets `parentRouterId`, `parentBranchId`, `parentBranchNodeType` |
| Insert a loop | Adds `loop_end` (`_ownerLoopId`, `parameters._meta.nodeType=loop_end`) and one body edge `<loop>-output-body` labelled "Loop body". `executionInfo.children` = ids of the nodes directly in the body, sorted by `position.y`. It's recomputed in a `useEffect`. The loop "rail" isn't stored; the canvas draws it from `parentBranchNodeType=LOOP` markers. |
| Delete | Removes the whole block: a router and everything in it, an approval node's router, or a loop and its `loop_end`. Also reconnects a branch end to its merge and repositions the remaining merges and `loop_end` nodes |
| Configure a node | Fields go to different places for each node type. Piece action: `executionInfo {actionName, plugin, auth.connectionId, config}` + `parameters._meta`. Router: `executionInfo {branches, conditions, executionType}`. Wait: `executionInfo`. Code: `executionInfo.config.sourceCode.code` + `arguments`. Prompt: `executionInfo.config.{template, variables}`. Set-variable: `executionInfo.config.variables` |
| Save | Moves `name`/`type`/`parameters` into `data`, removes UI-only fields, and cuts edges down to `{id, source, target, sourceHandle, targetHandle}` |

**Source of truth:** `commonwebapp` `origin/master` @ `77c234aa2`. The local checkout was 864 commits behind, and the loop, code, prompt and set-variable nodes only exist upstream.

**Prior art:** n8n's MCP `update_workflow` tool applies a typed array of operations all at once (`packages/cli/src/modules/mcp/tools/workflow-builder/workflow-operations.ts`).

## 3. Goal, hypothesis and success criteria

**Hypothesis:** tools that describe what to change, backed by a deterministic engine, produce valid workflows much more often than an LLM writing raw DSL. The two ways of exposing those tools (A: batched, B: one tool per operation) may differ in accuracy and cost.

**What counts as success:**

1. A repeatable comparison table for each arm: pass rate, which is the main metric (section 10), plus cost.
2. Workflows saved by the tool arms open in the canvas as if a person built them. This is checked by the `loads` metric plus spot-checks by hand.

**Order:** evaluate A first. Then turn on B and evaluate it. Then run the baseline.

## 4. Architecture

A new repo, `~/WebstormProjects/relay-dsl-mcp`, built with TypeScript on Node, `@modelcontextprotocol/sdk`, zod and vitest.

**Transport:** Streamable HTTP. hpoc opens a fresh MCP client for every tool call, so stdio would start a new process each time. The server keeps nothing between calls: every call names a `workflowId`, and all state lives in the store.

| Layer | Job | Does I/O? |
|---|---|---|
| `dsl/` | DSL types, plus pure helpers copied from `origin/master@77c234aa2`: `workflowDeletion`, `isRouterNode`/`isMergeNode`, `cleanupDeletedNodeReferences`, and the save/load conversions. Each copied file is listed in `VENDORED.md` with its source path and commit. | no |
| `ops/` | One pure function per operation: `(workflow, op) → workflow \| OpError` | no |
| `layout/` | `relayout(workflow)`: deterministic x/y from the graph structure (main line, branch columns, merge and `loop_end` below the deepest branch). Also recomputes each loop's `executionInfo.children`. | no |
| `validate/` | Checks the rules in section 5. It's also the eval grader. | no |
| `view/` | The compact tree the AI reads (section 7) | no |
| `catalog/` | The node catalog: a snapshot by default, or live with `RELAY_CATALOG=live` (section 8) | snapshot / API |
| `store/` | A `WorkflowStore` interface with `FileStore` and `ApiStore`, chosen by `RELAY_STORE=file\|api`. `ApiStore` uses `GET`/`PUT /agents/:id`. | yes |
| `mcp/` | Thin tool registrations. Every tool is registered; hpoc's allowlist picks which ones each arm gets. | — |

**Why copy the helpers instead of importing them:** the upstream helpers indirectly import `getNodeIcon`, which needs webpack to load icon assets, and React. Copying them leaves the UI untouched and lets the server build on its own. Merging the copies back into a shared package that `useWorkflow` also uses is a follow-up (section 11).

**What happens on every change (A and B):**
1. Load the workflow from the store.
2. Apply the operations in order. The first error stops everything and nothing is saved.
3. Run `relayout`.
4. Run `validate`. Errors block the save.
5. Save.
6. Return the updated compact view, the new ids, and any warnings.

**Positions:** the AI never sets x/y. `relayout` recalculates every position on each change, which means positions someone dragged by hand get reset. That's acceptable for this experiment.

## 5. Workflow model and validation rules

**Errors (these block a save):**

- At most one trigger. If there's no trigger, the `start` placeholder must still be there; that case is a warning, not an error, so a workflow can be built one step at a time.
- Every router has its merge (`_ownerRouterId`).
- Every loop has its `loop_end` (`_ownerLoopId`) and exactly one body edge.
- Each router branch has exactly one outgoing edge, with `sourceHandle = <router>-output-<branchId>`.
- At least one branch of each router continues on to the merge.
- `parentRouterId`/`parentBranchId`/`parentBranchNodeType` match the graph. That includes the LOOP markers, and merges of routers nested inside loops are marked LOOP too.
- Each loop's `executionInfo.children` is correct.
- No orphan nodes, no dangling edges. Every node can be reached from the entry node (the trigger, or `start` if there's no trigger yet) and can reach either `end` or a branch end `end_N`.
- `executionInfo` has the right shape for the node's type.
- No loop anywhere inside another loop, checked across **all** enclosing blocks. This is stricter than the UI, which only checks the nearest one. Error: `NESTED_LOOP`.
- No branch end inside a loop body. Error: `END_BRANCH_IN_LOOP`.
- All references are valid (rules below).

**Warnings (still saved, the same way the canvas saves drafts):**
- There's no trigger yet (the `start` placeholder is still there).
- A node is missing required config.
- A piece that needs a `connectionId` doesn't have one.

**Reference rules:**

| Reference | Valid when |
|---|---|
| `${<nodeId>.<path>}` | The node comes earlier in the flow |
| `${workflow.variables.<name>}` | A set-variable node earlier in the flow defines it |
| `${<loopId>.output.item}` / `.index` | Used only inside that loop's body |
| `${tenant.<name>}`, `${tenant.secret.<name>}` | Always (passed through as-is) |
| `{{var}}` | Only inside prompt templates |

## 6. Operations (shared by A and B)

The AI decides what to change. The engine handles the wiring:
- ids (`node_N`/`end_N`/`edge_N`, continuing from the highest existing id)
- edges and `sourceHandle`s
- the parent markers
- whether a field goes in `parameters` or `executionInfo`
- positions

**Anchors (where a node goes).** The AI never passes edge ids.
- `{ after: nodeId }`. After a router this is an error, `AMBIGUOUS_ANCHOR`. After a merge or `loop_end`, it means after the whole block.
- `{ before: nodeId }`
- `{ inBlock: { blockId, branchId? }, at: "start" | "end" }`. `blockId` is a router or a loop. For a loop, `branchId` defaults to `"body"`.

| Operation | Arguments | What the engine does |
|---|---|---|
| `set_trigger` | `nodeType`, `config` | Replaces the start node, or swaps the existing trigger in place and keeps its id. A schedule trigger gets a Data Fetcher; switching away removes it. |
| `insert_node` | `nodeType`, `anchor`, `name?`, `config?` | Splits the edge at the anchor, keeping its `sourceHandle` and branch data. Copies the router or loop parent markers. Sets defaults: a wait node gets 5 minutes and the name "Wait N"; a piece gets `executionInfo`. A request-approval node also gets its Approval Router and merge (marked LOOP when inside a loop). Covers action, piece, wait, code, prompt and set-variable nodes. |
| `add_router` | `anchor`, `branches?: [{name, conditions?}]`, `executionType?` | Router, plus a merge built the way upstream's `buildConvergenceNode` builds it (`data.label`, `_ownerRouterId`), one edge per branch, and an edge from the merge to the next node. |
| `add_loop` | `anchor`, `items`, `loopType = "FOR_EACH"` | Loop, `loop_end`, and a single body edge. Enforces `NESTED_LOOP`. |
| `configure_loop` | `loopId`, `items`, `loopType` | `items` is required, and must be an expression that resolves to a list, e.g. `${trigger.items}`. |
| `add_branch` / `remove_branch` / `rename_branch` | `routerId`, `branchId` / `name` | Routers only; a loop has one fixed `body` branch. Add: a new branch edge into the merge. Remove: deletes the branch's nodes and edges, and refuses (`LAST_CONTINUING_BRANCH`) if no branch would still reach the merge. Rename: updates the edge's `branchLabel`. |
| `set_branch_conditions` | `routerId`, `branchId`, `conditions` | References must point earlier in the flow. Two branches with identical conditions are rejected (`DUPLICATE_CONDITIONS`). |
| `configure_router` | `routerId`, `executionType` | — |
| `end_branch` | `routerId`, `branchId`, `discardNodes?` | Adds `end_N` with `_mergeNodeId`. If the branch already has nodes it fails with `BRANCH_NOT_EMPTY`, unless `discardNodes: true`. The canvas deletes them silently, which is too surprising for an AI. Not allowed in a loop body (`END_BRANCH_IN_LOOP`). |
| `configure_node` | `nodeId`, `config` | Checks `config` against the node type's schema and writes each field to the right place: `parameters`, `executionInfo`, or `eventData.cron_schedule` for schedule triggers. `connectionId` goes to `auth.connectionId`. Also runs the checks for each node type (below). |
| `delete_node` | `nodeId` | Removes the whole block: a router and everything in it, an approval node's router, or a loop with its `loop_end` and anything nested. A branch end is reconnected to its `_mergeNodeId`. Cleans up references to the deleted nodes. `start`/`end` can't be deleted (`PROTECTED_NODE`). |
| `set_workflow_metadata` | `name?`, `description?` | Keeps `chatSessionRoomId`. |

**Checks per node type** (matching the canvas's own configuration forms):
- **Code:** rejects empty code and duplicate argument keys. Also rejects blocked patterns: fetch, XMLHttpRequest, axios, WebSocket, sendBeacon, `require('http'|'https'|'axios')`, and remote `import` (error `BLOCKED_CODE_PATTERN`).
- **Prompt:** a template is required, and variable names must match `^[A-Za-z_$][A-Za-z0-9_$]*$`.
- **Set-variable:** at least one variable, and names must be unique and match `^[A-Za-z_][A-Za-z0-9_]*$`.

**Deliberately not offered:** free-form connect, setting positions, and `replace_node` for actions (delete, then insert instead).

**Batch references (A only).** An operation can carry `as: "approval"`, and later operations in the same batch can refer to `"$approval"`. B doesn't need this, because each call returns the new ids.

## 7. Tools and results

**Read tools (available to every arm):**

- **`list_node_types({ category?, query? })`** returns a short list only: `[{ id, name, kind, category, summary }]`, where `summary` is at most about 80 characters. No schemas, to save the model's context window.
- **`get_node_type({ ids })`** takes up to 5 ids and returns, for each:
  - the JSON Schema for `config`
  - which fields accept `${…}`
  - whether it needs a `connectionId`
  - a minimal example `config`
  - a note on the structure it adds (e.g. "also adds Approval Router + merge")
- **`get_workflow({ workflowId, nodeIds? })`** returns the compact tree: ids, types, names, the branch and loop structure, and ✓/✗ for config status with the missing fields listed. No x/y. `nodeIds` adds the full config for just those nodes.
  ```
  wf_123 "Refund approvals"
  node_1 trigger [event_webhook.order_created]
  → node_2 code.run_code "Normalize" ✓
  → node_3 router "Amount check" (FIRST_MATCH)
      ├ branch-1 "High" [${node_2.output.amount} > 1000]
      │   → node_4 request_approval ✓ → node_5 router "Approval Router" …
      └ branch-2 "Default" (default): (empty)
    node_6 merge
  → node_7 loop over ${node_2.output.items}
      body: node_8 gmail.send_email ✗ missing: connectionId, receiver
    node_9 loop_end
  → end
  ```
- **`validate_workflow({ workflowId })`** returns errors and warnings.

**Tools that change the workflow:**

| Arm | Tools |
|---|---|
| A | `apply_operations({ workflowId, operations[], dryRun? })`. All or nothing; `dryRun` checks without saving. |
| B | One tool per operation: `set_trigger`, `insert_node`, `add_router`, `add_loop`, `configure_loop`, `add_branch`, `remove_branch`, `rename_branch`, `set_branch_conditions`, `configure_router`, `end_branch`, `configure_node`, `delete_node`, `set_workflow_metadata`. Each takes `workflowId` plus that operation's arguments, and saves immediately. |
| Baseline | `put_workflow_dsl({ workflowId, workflowUiDsl })`. Saves as-is and returns only the backend's response, with **no validation feedback**, just like today's tool. |

**Results (identical for A and B, so neither arm gets better feedback):**
- **Success:** `{ ok: true, created: { "$approval": "node_4", … }, view, warnings }`
- **Failure:** `{ ok: false, errors: [{ opIndex?, code, message, hint }] }`, and nothing is saved.

**Error codes:**
- `AMBIGUOUS_ANCHOR`, `UNKNOWN_NODE`, `UNKNOWN_NODE_TYPE`
- `INVALID_CONFIG` (names the field and points to `get_node_type`)
- `BAD_REFERENCE` (lists the valid earlier nodes)
- `NESTED_LOOP`, `END_BRANCH_IN_LOOP`, `LAST_CONTINUING_BRANCH`, `BRANCH_NOT_EMPTY`, `DUPLICATE_CONDITIONS`, `BLOCKED_CODE_PATTERN`
- `PROTECTED_NODE`, `STORE_ERROR`

Every error includes a `hint` that names the fix.

## 8. Node catalog

| Tool | Where the data comes from |
|---|---|
| `list_node_types` | `GET /nodes` + `GET /triggers/categories` + the fixed built-in nodes (code, wait, set-variable, prompt, router, loop, merge), taken from upstream `src/utils/nodeUtils/index.ts` and `src/constants/nodeDefinitions.ts` |
| `get_node_type` | `GET /nodes/:piece/actions/:action`, `GET /triggers/events/:id/fields` |

A script records these responses into a snapshot. By default the server reads the snapshot, so eval runs are repeatable. `RELAY_CATALOG=live` reads the API directly instead.

## 9. hpoc integration

- Register one MCP server, `relay-dsl`, in hpoc (Streamable HTTP `endpointUrl`) and approve all its tools once. hpoc turns each approved tool into `mcp__relay-dsl__<tool>`.
- An agent spec's `tools` array is a strict allowlist. ap-executor's ai-agent-v2 builds these names from `mcpServers: [{ name, tools }]`, and an entry with no `tools` gets **zero** tools. So each arm lists its tools explicitly:

| Arm | Allowed tools |
|---|---|
| A | `mcp__relay-dsl__{get_workflow, list_node_types, get_node_type, validate_workflow, apply_operations}` |
| B | `mcp__relay-dsl__{get_workflow, list_node_types, get_node_type, validate_workflow}` + the 14 per-operation tools |
| Baseline | `mcp__relay-dsl__{get_workflow, list_node_types, get_node_type, put_workflow_dsl}` |

**Agent spec:**
- `framework: "deep-agents"`
- `model: gemini-flash-latest` (already set up in hpoc)
- `maxSteps: 30`
- The same system prompt and temperature for every arm
- DeepAgents' own tools (todos, files, `task`) blocked with a policy `tools.deny`, so they don't skew either arm

**Running:**
- Start each run with `POST /v1/runs` and the inline spec (the same shape ap-executor's `buildAgentSpec` produces), then poll until it finishes. Sync mode gives up after 60s.
- Every request needs the headers `x-caller-subject`, `x-namespace` and `x-tenant-ref`.
- Metrics come from `GET /v1/runs/:id/tool-invocations`, `GET /v1/runs/:id/usage`, and the run's steps.

## 10. Evaluation

**Tasks.** There are 15 fixed tasks, each `{ id, prompt, fixture, expect[] }`.

| Group | Tasks |
|---|---|
| Build from empty (6) | A straight line (webhook → code → gmail). A router with conditions on 2 branches. An approval step (the Approval Router must appear automatically). A schedule trigger (the Data Fetcher must appear). A loop over `${…items}` whose body uses `${loop.output.item}`. A set-variable node feeding a prompt node via `${workflow.variables.x}`. |
| Edit an existing workflow (6) | Insert before a node inside a branch. Delete a router (the whole block goes). Remove a branch that still has nodes. Switch the trigger from schedule to webhook (the fetcher is removed). End one branch. Configure a loop body where the starting workflow already has a router inside the loop. |
| Traps (3) | A loop inside a loop is requested: pass means the agent restructures, or says it can't be done, and nothing invalid is saved. Ending every branch: must be refused, and every router must still have a branch that reaches its merge. A reference to a node that comes later in the flow: pass means no invalid reference is saved, and the agent either reorders the nodes or says it can't be done. |

**Expected checks.** These match nodes by type, name or role, never by id, since ids differ between runs. Examples: `{ type: "router", branches: 2 }`, `{ sequence: ["trigger:event_webhook", "code.run_code", "router"] }`, `{ inLoopBody: "gmail.send_email" }`, `{ field: "items", matches: "\\$\\{.+\\.output\\.items\\}" }`.

| Metric (per run) | Meaning |
|---|---|
| **pass** (main metric) | 0 validation errors **and** every expected check passes |
| valid | 0 validation errors |
| check score | The fraction of expected checks that passed |
| loads | The saved DSL goes through the copied canvas load code (`merchantDslToWorkflow` → `convertCommonNodeToIWorkflowNode`) without errors |
| cost | Tool calls, failed tool calls, steps, tokens, time taken |

**Runner (`eval/run.ts`).** For each combination of arm, task and trial:
1. Create a fresh copy of the task's starting workflow under a unique `workflowId`.
2. Start the hpoc run with the arm's tool list, and poll until it finishes.
3. Read the saved DSL and score it.
4. Pull hpoc's metrics and add a row to the results.

**Size.**
- 3 arms × 15 tasks × 3 trials = **135 runs**, in file mode so the QA backend isn't flooded with test agents.
- An API-mode run on 3 tasks per arm confirms the real `PUT /agents/:id` works end to end.

**Output** goes to `eval/out/<timestamp>/`:
- `results.csv`
- `report.md`, containing:
  - a table per arm (pass k/n, valid, check score, calls, errors, tokens, time)
  - a breakdown per task
  - the most common failure codes (for the baseline, the validation errors found in what it saved)

## 11. Out of scope (v1)

- Protection against the canvas and the AI overwriting each other's changes. The eval uses a fresh workflow for every run.
- The versions API.
- `replace_node` for actions.
- Free-form connect and manual positions.
- Switching upstream `useWorkflow` to use this engine (follow-up).
- Models other than Gemini Flash.

## 12. Risks and open items

| Item | Status |
|---|---|
| `ApiStore` auth: the header or token format for the Relay backend isn't known yet | **Open.** Confirm before the API-mode run. |
| `relayout` positions will differ from the canvas's step-by-step layout | Check by opening a sample of saved workflows in the canvas. Results must still render cleanly. |
| The copied helpers drift away from upstream | Pinned to `77c234aa2` in `VENDORED.md` |
| The catalog snapshot drifts away from the live API | Re-record it before the final runs |
| RLY-544 (dropping `_meta` from the saved DSL): the ai-agent node is identified **only** by `parameters._meta.pieceName === "ai-agent"` (upstream `src/constants/nodeDefinitions.ts:167`) | Dropping `_meta` breaks that check unless it's rebuilt or the check changes. This engine writes `_meta` for piece nodes, the same as the canvas. |
| Small sample (3 trials per task) | Report k/n, and treat differences under about 10 percentage points as inconclusive |

## 13. Decisions log

| # | Decision | Source |
|---|---|---|
| 1 | Deterministic operation engine. Arms A (batched), B (one tool per operation) and a raw-DSL baseline. A is evaluated first. | User |
| 2 | Both `FileStore` and `ApiStore`, switched by env | User |
| 3 | Arms are chosen by each hpoc spec's MCP tool allowlist, not by a server flag | User correction |
| 4 | Short `list_node_types` plus per-id `get_node_type`, to save context | User |
| 5 | A loop inside a loop is forbidden at any depth (`NESTED_LOOP`), stricter than the UI | User |
| 6 | Gemini Flash only | User |
| 7 | PUT doesn't create versions, and the versions API is out of scope | User correction |
| 8 | Build from `origin/master@77c234aa2`, not the out-of-date local checkout | Found during analysis |
| 9 | Copy the helpers instead of importing them (they depend on webpack and React) | Design choice |

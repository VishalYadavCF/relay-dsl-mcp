# Vendored code

| Local file | Upstream source | Commit |
|---|---|---|
| `eval/canvasLoad.ts` (`merchantDslToWorkflow`) | `commonwebapp/workflow-builder/src/utils/workflowStorage/utils.ts` | `77c234aa2` |
| `eval/canvasLoad.ts` (`convertCommonNodeToIWorkflowNode`) | `commonwebapp/workflow-builder/common/src/types/node/utils.ts` | `77c234aa2` |
| `test/fixtures/templates/*.json` | `commonwebapp/workflow-builder/src/templates/*.json` | `77c234aa2` |

The engine (`src/`) does not import upstream code: it re-implements the canvas's structural
behaviour against the persisted DSL shape observed at the same commit (useWorkflow addNode,
buildConvergenceNode, buildApprovalSetup, workflowDeletion, cleanupDeletedNodeReferences,
node definitions and loop/router defaults). Re-check those files when upstream changes.

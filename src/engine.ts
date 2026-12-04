import { Catalog } from "./catalog/catalog.js";
import { Workflow, WorkflowDsl } from "./dsl/types.js";
import { normalize } from "./layout/normalize.js";
import { Created, Editor } from "./ops/apply.js";
import { OpError, ToolError } from "./ops/errors.js";
import { Operation, OperationSchema } from "./ops/schemas.js";
import { Issue, validate } from "./validate/validate.js";

export type ApplyResult =
  | { ok: true; dsl: WorkflowDsl; created: Created; warnings: Issue[] }
  | { ok: false; errors: ToolError[] };

/** Replace "$alias" / "$alias.key" / "${$alias." / "${$alias.key." tokens with ids created earlier in the batch. */
function substitute<T>(v: T, aliases: Map<string, string>): T {
  if (!aliases.size) return v;
  if (typeof v === "string") {
    const exact = v.match(/^\$([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)$/);
    if (exact && aliases.has(exact[1])) return aliases.get(exact[1]) as T;
    return v.replace(/\$\{\$([A-Za-z_][A-Za-z0-9_]*)(\.[A-Za-z_][A-Za-z0-9_]*)?\./g, (m, a, key) => {
      if (key && aliases.has(a + key)) return `\${${aliases.get(a + key)}.`;
      if (aliases.has(a)) return `\${${aliases.get(a)}${key ?? ""}.`;
      return m;
    }) as T;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, aliases)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, aliases)])) as T;
  return v;
}

export function applyOperations(dsl: WorkflowDsl, ops: Operation[], catalog: Catalog): ApplyResult {
  const ed = new Editor(dsl, catalog);
  const aliases = new Map<string, string>();
  const created: Created = {};
  for (let i = 0; i < ops.length; i++) {
    const parsed = OperationSchema.safeParse(substitute(ops[i], aliases));
    if (!parsed.success) {
      const msg = parsed.error.issues.slice(0, 3).map((x) => `${x.path.join(".") || "(op)"}: ${x.message}`).join("; ");
      return { ok: false, errors: [{ ...(ops.length > 1 && { opIndex: i }), code: "INVALID_ARGS", message: msg, hint: `Check the arguments of '${(ops[i] as any)?.op}'.` }] };
    }
    const op = parsed.data;
    try {
      const out = ed.apply(op);
      const primary = Object.values(out)[0];
      if (op.as && typeof primary === "string") {
        aliases.set(op.as, primary);
        for (const [k, id] of Object.entries(out).slice(1)) if (typeof id === "string") aliases.set(`${op.as}.${k}`, id);
      }
      for (const [k, id] of Object.entries(out)) created[op.as ? (k === Object.keys(out)[0] ? `$${op.as}` : `$${op.as}.${k}`) : ops.length > 1 ? `${i}.${k}` : k] = id;
    } catch (err) {
      if (err instanceof OpError) return { ok: false, errors: [err.toJSON(ops.length > 1 ? i : undefined)] };
      return { ok: false, errors: [{ ...(ops.length > 1 && { opIndex: i }), code: "INTERNAL", message: String((err as Error)?.message ?? err), hint: "This is an engine bug; try a different operation." }] };
    }
  }
  const norm = normalize(ed.dsl);
  if (norm.issues.length) {
    return { ok: false, errors: norm.issues.map((i) => ({ code: "INVALID_STRUCTURE", message: `${i.code}: ${i.message}`, hint: "The operations produce an invalid structure.", ...(i.nodeId && { nodeId: i.nodeId }) })) };
  }
  const v = validate(norm.dsl, catalog);
  if (v.errors.length) return { ok: false, errors: v.errors.map((e) => ({ code: e.code, message: e.message, hint: e.hint ?? "Fix the reported node and retry.", ...(e.nodeId && { nodeId: e.nodeId }) })) };
  return { ok: true, dsl: norm.dsl, created, warnings: v.warnings };
}

/**
 * The next stored version of `wf` with the edited DSL. The name is saved exactly as given. Only an edit that
 * changed metadata.displayName (set_workflow_metadata) renames the workflow; any other edit keeps the stored
 * name, so DSL metadata that went stale (e.g. after a rename in the UI) never reverts a rename.
 */
export function withVersionBump(wf: Workflow, dsl: WorkflowDsl): Workflow {
  const edited = dsl.metadata?.displayName as string | undefined;
  const renamed = edited !== undefined && edited !== wf.dsl.metadata?.displayName;
  const displayName = renamed ? edited : wf.displayName;
  const description = (dsl.metadata?.description as string | undefined) ?? wf.description;
  return {
    ...wf,
    displayName,
    description,
    dsl: {
      ...dsl,
      version: (wf.dsl.version ?? 0) + 1,
      metadata: { ...(dsl.metadata ?? {}), displayName, description: description ?? "" },
      ...(wf.dsl.chatSessionRoomId && { chatSessionRoomId: wf.dsl.chatSessionRoomId }),
    },
  };
}

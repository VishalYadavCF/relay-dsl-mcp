import { BUILTINS, PIECE_GUIDANCE } from "./builtin.js";
import { CatalogEntry, ConfigSchema, truncate } from "./types.js";

function withGuidance(e: CatalogEntry): CatalogEntry {
  const g = PIECE_GUIDANCE[e.id];
  if (!g) return e;
  return { ...e, structuralNote: e.structuralNote ?? g.structuralNote, outputs: e.outputs ?? g.outputs, example: e.example ?? g.example };
}

export class Catalog {
  private readonly byId = new Map<string, CatalogEntry>();

  constructor(entries: CatalogEntry[]) {
    for (const e of entries) this.byId.set(e.id, e);
  }

  /** Built-in nodes only. Every trigger and piece action comes from the live catalog, see withLive. */
  static default() {
    return new Catalog([...BUILTINS]);
  }

  /**
   * The full catalog for one request: the built-in nodes plus the triggers and piece actions loaded live, with
   * the MCP's drafting guidance (PIECE_GUIDANCE) added where the live entry does not already carry it.
   */
  static withLive(liveEntries: CatalogEntry[]) {
    return new Catalog([...liveEntries.map(withGuidance), ...BUILTINS]);
  }

  get(id: string) {
    return this.byId.get(id);
  }

  /** Accepts "gmail.send_email", "gmail-send_email" (canvas data.id) or the bare id. */
  resolve(id: string): CatalogEntry | undefined {
    const direct = this.byId.get(id);
    if (direct) return direct;
    for (const e of this.byId.values()) if (e.piece && `${e.piece.pieceName}-${e.piece.actionName}` === id) return e;
    return undefined;
  }

  list(filter: { category?: string; query?: string; kind?: string } = {}) {
    const q = filter.query?.toLowerCase();
    return [...this.byId.values()]
      .filter((e) => !filter.category || e.category === filter.category)
      .filter((e) => !filter.kind || e.kind === filter.kind)
      .filter((e) => !q || `${e.id} ${e.name} ${e.summary}`.toLowerCase().includes(q))
      .map((e) => ({ id: e.id, name: e.name, kind: e.kind, category: e.category, summary: truncate(e.summary) }));
  }

  detail(id: string) {
    const e = this.resolve(id);
    if (!e) return undefined;
    return {
      id: e.id,
      name: e.name,
      kind: e.kind,
      configSchema: e.configSchema,
      referenceFields: Object.entries(e.configSchema.properties)
        .filter(([, f]) => f.acceptsReference)
        .map(([k]) => k),
      needsConnection: !!e.needsConnection,
      example: e.example,
      structuralNote: e.structuralNote,
      outputs: e.outputs ?? (e.kind === "piece_action" ? "The action's result: ${<thisNodeId>.output.<path>}" : undefined),
      useOperation: e.useOperation,
      approximate: e.approximate,
    };
  }
}

export interface ConfigProblem {
  field: string;
  message: string;
  kind: "unknown" | "type" | "enum" | "required";
}

export function checkConfig(schema: ConfigSchema, config: Record<string, unknown>, opts: { partial?: boolean } = {}): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const reserved = new Set(["connectionId", "connection"]);
  for (const [k, v] of Object.entries(config)) {
    if (reserved.has(k)) continue;
    const f = schema.properties[k];
    if (!f) {
      if (!schema.additionalProperties) problems.push({ kind: "unknown", field: k, message: `Unknown field '${k}'. Known fields: ${Object.keys(schema.properties).join(", ") || "(none)"}` });
      continue;
    }
    if (f.type !== "any" && v !== null && v !== undefined) {
      const actual = Array.isArray(v) ? "array" : typeof v;
      const ok = f.type === actual || (f.type === "number" && actual === "string" && f.acceptsReference);
      if (!ok) problems.push({ kind: "type", field: k, message: `Field '${k}' must be ${f.type}, got ${actual}` });
    }
    if (f.enum && v !== undefined && v !== null && v !== "" && !f.enum.includes(v as string)) problems.push({ kind: "enum", field: k, message: `Field '${k}' must be one of ${f.enum.join(", ")}` });
  }
  if (!opts.partial) {
    for (const r of schema.required ?? []) {
      if (config[r] === undefined || config[r] === null || config[r] === "") problems.push({ kind: "required", field: r, message: `Required field '${r}' is missing` });
    }
  }
  return problems;
}

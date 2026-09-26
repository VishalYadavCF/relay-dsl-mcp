export interface FieldSchema {
  type: "string" | "number" | "boolean" | "object" | "array" | "any";
  description?: string;
  enum?: (string | number)[];
  default?: unknown;
  acceptsReference?: boolean;
}

export interface ConfigSchema {
  type: "object";
  properties: Record<string, FieldSchema>;
  required?: string[];
  additionalProperties?: boolean;
}

export type CatalogKind = "trigger" | "piece_action" | "builtin";

export interface PieceBuild {
  pieceName: string;
  pieceDisplayName: string;
  pieceVersion: string;
  pieceLogoUrl: string;
  actionName: string;
  actionDisplayName: string;
}

export interface TriggerBuild {
  eventData: Record<string, unknown>;
  triggerGroup?: Record<string, unknown>;
  category: string;
  description: string;
}

export interface CatalogEntry {
  id: string;
  name: string;
  kind: CatalogKind;
  category: string;
  summary: string;
  configSchema: ConfigSchema;
  needsConnection?: boolean;
  example?: Record<string, unknown>;
  structuralNote?: string;
  /** How downstream steps reference this node's output. */
  outputs?: string;
  /** Only for approximations of shapes not yet confirmed against the live API. */
  approximate?: boolean;
  piece?: PieceBuild;
  trigger?: TriggerBuild;
  /** For built-ins: which structural operation must be used instead of insert_node, if any. */
  useOperation?: string;
}

export const truncate = (s: string, n = 80) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

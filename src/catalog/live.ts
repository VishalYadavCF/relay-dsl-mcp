import { createWfcdGet, WfcdIdentity } from '../wfcd.js';
import { CatalogEntry, ConfigSchema, FieldSchema } from './types.js';

// Catalog read live from workflowsvc, so the MCP offers exactly the pieces, actions and triggers the UI and the
// executor serve. Only the built-in nodes stay static, because they are structural UI constructs rather than
// anything workflowsvc serves. There is deliberately no fallback to a bundled list: if the load fails, the MCP
// reports it rather than silently offering a stale or partial catalog.
//
// Algorithm (both parts load in parallel):
//   1. GET /wfcd/v1/node-catalog/nodes                 -> the pieces (name, display name, version, logo)
//   2. GET /wfcd/v1/node-catalog/nodes/{piece}/actions -> every action of a piece WITH its props, in one call
//   3. GET /wfcd/v1/triggers/categories                -> categories > groups > events, from trigger-config-v2.yaml
//   4. GET /wfcd/v1/triggers/events/{id}/fields        -> only for schedule events, whose config is their fields
//   5. Map each action's props to a ConfigSchema, and each active event to a trigger CatalogEntry.
// The result is cached per (workflowsvc, merchant) for a TTL, and concurrent loads for the same key share one
// in-flight request. The cache is keyed by merchant so one merchant's view of the catalog is never served to
// another, even though today's catalog content is not merchant-specific.

interface LivePiece {
  name: string;
  displayName?: string;
  logoUrl?: string;
  version?: string;
}

interface LiveProp {
  displayName?: string;
  description?: string;
  type?: string;
  required?: boolean;
  defaultValue?: unknown;
}

interface LiveAction {
  name: string;
  displayName?: string;
  description?: string;
  requireAuth?: boolean;
  props?: Record<string, LiveProp>;
}

interface Envelope<T> {
  data?: T;
}

interface LiveTriggerEvent {
  event_id: string;
  event_type?: string;
  display_name?: string;
  description?: string;
  status?: string;
}

interface LiveTriggerGroup {
  group_id: string;
  name?: string;
  display_name?: string;
  icon?: string;
  events?: LiveTriggerEvent[];
}

interface LiveTriggerCategory {
  category_id: string;
  trigger_groups?: LiveTriggerGroup[];
}

// Schedule events are configured through their fields (interval, hour, ...); other triggers take no config.
const SCHEDULED_CATEGORY = 'cat_scheduled';

interface LiveTriggerField {
  field_path: string;
  data_type?: string;
  values?: unknown[] | null;
  required?: boolean;
  field_name?: string;
}

// Fields that are not part of the saved scheduleConfig.
const NON_SCHEDULE_CONFIG_FIELDS = new Set(['displayName', 'inputTemplate']);

/**
 * Schedule fields become flat config keys: `scheduleConfig.triggerInterval` is configured as `triggerInterval`.
 * A dropdown with plain string values is constrained to them; integers are numbers.
 */
export function scheduleConfigSchema(fields: LiveTriggerField[]): ConfigSchema {
  const properties: Record<string, FieldSchema> = {};
  const required: string[] = [];
  for (const f of fields) {
    if (NON_SCHEDULE_CONFIG_FIELDS.has(f.field_path)) continue;
    const key = f.field_path.replace(/^scheduleConfig\./, '');
    const options = (f.values ?? []).filter((v): v is string | number => typeof v !== 'object');
    properties[key] = {
      type: f.data_type === 'integer' ? 'number' : 'string',
      ...(f.field_name && { description: f.field_name }),
      ...(options.length > 0 && { enum: options }),
      acceptsReference: true,
    };
    if (f.required) required.push(key);
  }
  return { type: 'object', properties, ...(required.length && { required }) };
}

// Dropdown values may be numbers or ids resolved at design time, and the list endpoint does not expose their
// options, so dropdowns and unknown types are left unconstrained instead of risking false validation errors.
const FIELD_TYPE: Record<string, FieldSchema['type']> = {
  SHORT_TEXT: 'string',
  LONG_TEXT: 'string',
  NUMBER: 'number',
  CHECKBOX: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
};

export function toConfigSchema(props: Record<string, LiveProp> = {}): ConfigSchema {
  const properties: Record<string, FieldSchema> = {};
  const required: string[] = [];
  for (const [key, p] of Object.entries(props)) {
    const label = [p.displayName, p.description].filter(Boolean).join(': ');
    properties[key] = {
      type: FIELD_TYPE[p.type ?? ''] ?? 'any',
      ...(label && { description: label }),
      ...(p.defaultValue !== null && p.defaultValue !== undefined && { default: p.defaultValue }),
      acceptsReference: true,
    };
    if (p.required) required.push(key);
  }
  // Dependent props that depend on a dropdown selection may not be listed, so unknown keys are tolerated.
  return {
    type: 'object',
    properties,
    ...(required.length && { required }),
    additionalProperties: true,
  };
}

/**
 * Whether the piece declares any connection. An action's own `requireAuth` flag cannot decide this: the executor
 * reports it as true for every action of every piece (it is the framework default), including pieces declared
 * with no auth at all (http, code, date-utils, data-summarizer...). The piece's auth list is the reliable signal:
 * empty means no connection exists to pick. `pieceHasAuth` is undefined when the piece is missing from the auth
 * listing, and then the action's flag is trusted so a real connection is never hidden.
 */
export function needsConnection(action: LiveAction, pieceHasAuth?: boolean): boolean {
  if (pieceHasAuth === false) return false;
  return action.requireAuth === true;
}

export function toEntry(piece: LivePiece, action: LiveAction, pieceHasAuth?: boolean): CatalogEntry {
  return {
    id: `${piece.name}.${action.name}`,
    name: `${piece.displayName ?? piece.name}: ${action.displayName ?? action.name}`,
    kind: 'piece_action',
    category: 'action-in-app',
    summary: action.description || action.displayName || action.name,
    configSchema: toConfigSchema(action.props),
    needsConnection: needsConnection(action, pieceHasAuth),
    piece: {
      pieceName: piece.name,
      pieceDisplayName: piece.displayName ?? piece.name,
      pieceVersion: piece.version ?? '',
      pieceLogoUrl: piece.logoUrl ?? '',
      actionName: action.name,
      actionDisplayName: action.displayName ?? action.name,
    },
  };
}

export function toTriggerEntry(
  category: LiveTriggerCategory,
  group: LiveTriggerGroup,
  event: LiveTriggerEvent,
  fields?: LiveTriggerField[],
): CatalogEntry {
  const name = event.display_name ?? event.event_id;
  const description = event.description ?? '';
  return {
    id: event.event_id,
    name,
    kind: 'trigger',
    category: category.category_id,
    summary: description || name,
    // Trigger filter conditions are not supported by workflowsvc (a trigger carrying them fails validation), so
    // only a schedule trigger takes configuration, from its own fields.
    configSchema: fields ? scheduleConfigSchema(fields) : { type: 'object', properties: {} },
    outputs:
      'The event payload: ${<triggerNodeId>.output.<path>}. Call get_trigger_payload for the exact fields.',
    trigger: {
      eventData: {
        status: event.status ?? 'active',
        category: category.category_id,
        event_id: event.event_id,
        event_type: event.event_type,
        description,
        display_name: name,
      },
      triggerGroup: {
        icon: group.icon,
        name: group.name,
        group_id: group.group_id,
        display_name: group.display_name,
      },
      category: category.category_id,
      description,
    },
  };
}

/** Runs `fn` over `items` with at most `limit` in flight, preserving order and failing fast on the first error. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface LiveCatalogOptions {
  ttlMs?: number;
  concurrency?: number;
}

export class LiveCatalogSource {
  private readonly ttlMs: number;
  private readonly concurrency: number;
  private readonly cache = new Map<string, { at: number; entries: CatalogEntry[] }>();
  private readonly inflight = new Map<string, Promise<CatalogEntry[]>>();

  constructor(opts: LiveCatalogOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.concurrency = opts.concurrency ?? 6;
  }

  async load(identity: WfcdIdentity): Promise<CatalogEntry[]> {
    const key = `${identity.baseUrl}|${identity.merchantId}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.entries;

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const p = this.fetchAll(identity)
      .then((entries) => {
        this.cache.set(key, { at: Date.now(), entries });
        return entries;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async fetchAll(identity: WfcdIdentity): Promise<CatalogEntry[]> {
    const get = createWfcdGet(identity);
    const [pieceEntries, triggerEntries] = await Promise.all([
      this.fetchPieceActions(get),
      this.fetchTriggers(get),
    ]);
    return [...triggerEntries, ...pieceEntries];
  }

  private async fetchPieceActions(get: ReturnType<typeof createWfcdGet>): Promise<CatalogEntry[]> {
    const [pieces, authByPiece] = await Promise.all([
      get<Envelope<LivePiece[]>>('/wfcd/v1/node-catalog/nodes').then((b) => b.data ?? []),
      this.fetchPieceAuth(get),
    ]);
    const perPiece = await mapLimit(pieces, this.concurrency, async (piece) => {
      const body = await get<Envelope<{ actions?: LiveAction[] }>>(
        `/wfcd/v1/node-catalog/nodes/${encodeURIComponent(piece.name)}/actions`,
      );
      return (body.data?.actions ?? []).map((a) => toEntry(piece, a, authByPiece.get(piece.name)));
    });
    return perPiece.flat();
  }

  /** piece name -> whether it declares a connection, from the single /nodes/auth listing. */
  private async fetchPieceAuth(get: ReturnType<typeof createWfcdGet>): Promise<Map<string, boolean>> {
    const body = await get<Envelope<{ pieces?: { name: string; auth?: unknown }[] }>>(
      '/wfcd/v1/node-catalog/nodes/auth',
    );
    const map = new Map<string, boolean>();
    for (const p of body.data?.pieces ?? []) {
      map.set(p.name, Array.isArray(p.auth) ? p.auth.length > 0 : Boolean(p.auth));
    }
    return map;
  }

  private async fetchTriggers(get: ReturnType<typeof createWfcdGet>): Promise<CatalogEntry[]> {
    // This endpoint returns a bare list; accept the {data} envelope too in case it is ever wrapped.
    const body = await get<LiveTriggerCategory[] | Envelope<LiveTriggerCategory[]>>(
      '/wfcd/v1/triggers/categories',
    );
    const categories = Array.isArray(body) ? body : (body.data ?? []);
    const perCategory = await Promise.all(
      categories.map((c) =>
        Promise.all(
          (c.trigger_groups ?? []).flatMap((g) =>
            (g.events ?? [])
              .filter((e) => (e.status ?? 'active') === 'active')
              .map(async (e) => {
                const fields =
                  c.category_id === SCHEDULED_CATEGORY
                    ? await get<LiveTriggerField[]>(
                        `/wfcd/v1/triggers/events/${encodeURIComponent(e.event_id)}/fields`,
                      )
                    : undefined;
                return toTriggerEntry(c, g, e, fields);
              }),
          ),
        ),
      ),
    );
    return perCategory.flat();
  }
}

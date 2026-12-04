import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';
import { Catalog } from '../src/catalog/catalog.js';
import { LiveCatalogSource, toConfigSchema } from '../src/catalog/live.js';

// A real HTTP server stands in for workflowsvc, so the loader's fetching, headers, caching and error handling
// run for real. The fake counts requests and records the merchant headers it was called with.

vi.useRealTimers();

const PIECES = [
  {
    name: 'whatsapp',
    displayName: 'WhatsApp Business',
    logoUrl: 'https://logo/wa.svg',
    version: '0.2.0',
  },
  { name: 'code', displayName: 'Code', logoUrl: 'https://logo/code.svg', version: '0.1.0' },
];

const ACTIONS: Record<string, unknown> = {
  whatsapp: {
    pieceName: 'whatsapp',
    actions: [
      {
        name: 'sendMessage',
        displayName: 'Send Message',
        description: 'Send a text message through WhatsApp',
        requireAuth: true,
        props: {
          phone_number_id: {
            displayName: 'Phone Number ID',
            type: 'DROPDOWN',
            required: true,
            defaultValue: null,
          },
          to: {
            displayName: 'To',
            description: 'The recipient',
            type: 'SHORT_TEXT',
            required: true,
            defaultValue: null,
          },
          preview: { displayName: 'Preview', type: 'CHECKBOX', required: false, defaultValue: false },
        },
      },
    ],
  },
  code: {
    pieceName: 'code',
    actions: [
      {
        name: 'run_code',
        displayName: 'Run Code',
        requireAuth: false,
        props: {
          inputs: { displayName: 'Inputs', type: 'JSON', required: false, defaultValue: {} },
        },
      },
    ],
  },
};

// Mirrors GET /triggers/categories: categories > trigger_groups > events. The schedule category must be
// loaded with its fields, and an inactive event must be dropped.
const CATEGORIES = [
  {
    category_id: 'cat_scheduled',
    trigger_groups: [
      {
        group_id: 'group_scheduled_001',
        name: 'scheduled',
        display_name: 'Scheduled',
        icon: 'clock',
        events: [
          {
            event_id: 'event_scheduled_simple_001',
            event_type: 'SCHEDULED_SIMPLE',
            display_name: 'Simple Schedule',
            description: 'Pick a simple repeating interval',
            status: 'active',
          },
        ],
      },
    ],
  },
  {
    category_id: 'cat_event_based',
    trigger_groups: [
      {
        group_id: 'group_refund_001',
        name: 'refund',
        display_name: 'Refund',
        icon: 'rotate-ccw',
        events: [
          {
            event_id: 'event_refund_status_001',
            event_type: 'REFUND_STATUS_WEBHOOK',
            display_name: 'Refund Status',
            description: 'Runs when a refund status changes',
            status: 'active',
          },
          { event_id: 'event_retired_001', event_type: 'RETIRED', status: 'inactive' },
        ],
      },
    ],
  },
  {
    category_id: 'cat_inbound_webhook',
    trigger_groups: [
      {
        group_id: 'group_webhook_001',
        name: 'inbound_webhook',
        display_name: 'Inbound Webhook',
        icon: 'webhook',
        events: [
          {
            event_id: 'event_webhook_inbound_001',
            event_type: 'INBOUND_WEBHOOK',
            display_name: 'Inbound Webhook',
            description: 'Triggers on an HTTP POST',
            status: 'active',
          },
        ],
      },
    ],
  },
];

// Mirrors GET /triggers/events/event_scheduled_simple_001/fields.
const SCHEDULE_FIELDS = [
  { field_path: 'scheduleConfig.triggerInterval', data_type: 'dropdown', values: ['Days', 'Weeks', 'Months'], required: true, field_name: 'Trigger Interval' },
  { field_path: 'scheduleConfig.intervalValue', data_type: 'integer', values: null, required: true, field_name: 'Interval Value' },
  { field_path: 'scheduleConfig.triggerAtHour', data_type: 'integer', values: null, required: false, field_name: 'Trigger at Hour (0-23)' },
  { field_path: 'displayName', data_type: 'string', values: null, required: false, field_name: 'Display Name' },
];

// Mirrors GET /node-catalog/nodes/auth: each piece with its auth list. A piece with no connection has none.
const AUTH_LISTING = [
  { name: 'whatsapp', auth: [{ type: 'CUSTOM_AUTH', required: true }] },
  { name: 'code', auth: null },
];

// One call for the piece list, one for the auth listing, one per piece, one for the trigger categories, and one
// for the schedule fields.
const CALLS_PER_LOAD = 1 + 1 + PIECES.length + 1 + 1;

describe('LiveCatalogSource', () => {
  let server: Server;
  let baseUrl: string;
  let requests: { url: string; merchant?: string }[];
  let failActionsFor: string | undefined;
  let failTriggers: boolean;
  let failAuth: boolean;
  let authListing: unknown[];
  let codeReportsRequireAuth: boolean;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      requests.push({
        url: req.url ?? '',
        merchant: req.headers['x-merchant-id'] as string | undefined,
      });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/wfcd/v1/node-catalog/nodes') {
        return send(200, { status: 'success', data: PIECES });
      }
      if (req.url === '/wfcd/v1/node-catalog/nodes/auth') {
        return failAuth
          ? send(500, { error: 'boom' })
          : send(200, { status: 'success', data: { pieces: authListing } });
      }
      if (req.url === '/wfcd/v1/triggers/categories') {
        // A bare list, exactly as workflowsvc returns it.
        return failTriggers ? send(500, { error: 'boom' }) : send(200, CATEGORIES);
      }
      if (req.url === '/wfcd/v1/triggers/events/event_scheduled_simple_001/fields') {
        return send(200, SCHEDULE_FIELDS);
      }
      const m = /^\/wfcd\/v1\/node-catalog\/nodes\/([^/]+)\/actions$/.exec(req.url ?? '');
      if (m && failActionsFor === m[1]) return send(500, { error: 'boom' });
      if (m && m[1] === 'code' && codeReportsRequireAuth) {
        // The executor reports requireAuth as true for every action, even for a piece with no auth.
        const code = ACTIONS.code as { actions: Record<string, unknown>[] };
        const actions = code.actions.map((a) => ({ ...a, requireAuth: true }));
        return send(200, { status: 'success', data: { ...code, actions } });
      }
      if (m && ACTIONS[m[1]]) return send(200, { status: 'success', data: ACTIONS[m[1]] });
      return send(404, {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  beforeEach(() => {
    requests = [];
    failActionsFor = undefined;
    failTriggers = false;
    failAuth = false;
    authListing = AUTH_LISTING;
    codeReportsRequireAuth = false;
  });

  const identity = (merchantId = 1) => ({ baseUrl, merchantId, userId: 1 });
  const pieceActions = <T extends { kind: string }>(entries: T[]) =>
    entries.filter((e) => e.kind === 'piece_action');

  it('LIVE-001: maps every piece action to a catalog entry with its build info and connection need', async () => {
    const entries = await new LiveCatalogSource().load(identity());

    const actions = pieceActions(entries);
    expect(actions.map((e) => e.id).sort()).toEqual(['code.run_code', 'whatsapp.sendMessage']);
    const send = actions.find((e) => e.id === 'whatsapp.sendMessage')!;
    expect(send).toMatchObject({
      name: 'WhatsApp Business: Send Message',
      kind: 'piece_action',
      needsConnection: true,
      summary: 'Send a text message through WhatsApp',
      piece: {
        pieceName: 'whatsapp',
        pieceVersion: '0.2.0',
        pieceLogoUrl: 'https://logo/wa.svg',
        actionName: 'sendMessage',
        actionDisplayName: 'Send Message',
      },
    });
    expect(actions.find((e) => e.id === 'code.run_code')!.needsConnection).toBe(false);
  });

  it('LIVE-002: maps props to a schema with required fields, typed fields and references allowed', () => {
    const schema = toConfigSchema((ACTIONS.whatsapp as any).actions[0].props);

    expect(schema.required).toEqual(['phone_number_id', 'to']);
    expect(schema.properties.to).toMatchObject({ type: 'string', acceptsReference: true });
    expect(schema.properties.preview).toMatchObject({ type: 'boolean', default: false });
    // Dropdown options are not exposed by the list endpoint, so they must not be constrained to a type.
    expect(schema.properties.phone_number_id.type).toBe('any');
    expect(schema.additionalProperties).toBe(true);
  });

  it('LIVE-003: sends the caller\'s merchant, and serves a second load from cache within the TTL', async () => {
    const source = new LiveCatalogSource();
    await source.load(identity(7));
    const first = requests.length;
    await source.load(identity(7));

    expect(first).toBe(CALLS_PER_LOAD);
    expect(requests).toHaveLength(first);
    expect(requests.every((r) => r.merchant === '7')).toBe(true);
  });

  it('LIVE-004: reloads once the TTL has passed', async () => {
    const source = new LiveCatalogSource({ ttlMs: 0 });
    await source.load(identity());
    await source.load(identity());

    expect(requests).toHaveLength(2 * CALLS_PER_LOAD);
  });

  it('LIVE-005: concurrent loads for one merchant share a single fetch', async () => {
    const source = new LiveCatalogSource();
    await Promise.all([source.load(identity()), source.load(identity()), source.load(identity())]);

    expect(requests).toHaveLength(CALLS_PER_LOAD);
  });

  it('LIVE-006: keeps one merchant\'s cache separate from another\'s', async () => {
    const source = new LiveCatalogSource();
    await source.load(identity(1));
    await source.load(identity(2));

    expect(requests).toHaveLength(2 * CALLS_PER_LOAD);
  });

  it('LIVE-007: fails the whole load if a piece cannot be read, and does not cache the failure', async () => {
    const source = new LiveCatalogSource();
    failActionsFor = 'code';
    await expect(source.load(identity())).rejects.toThrow(/HTTP 500/);

    failActionsFor = undefined;
    const entries = await source.load(identity());
    expect(pieceActions(entries)).toHaveLength(2);
  });

  it('LIVE-008: Catalog.withLive resolves live actions, while Catalog.default offers none', async () => {
    const live = Catalog.withLive(await new LiveCatalogSource().load(identity()));

    expect(live.resolve('whatsapp.sendMessage')?.kind).toBe('piece_action');
    expect(live.list({ kind: 'trigger' }).length).toBeGreaterThan(0);
    expect(Catalog.default().list({ kind: 'piece_action' })).toEqual([]);
  });

  it('LIVE-009: loads active event, webhook and schedule triggers, and leaves out inactive ones', async () => {
    const entries = await new LiveCatalogSource().load(identity());

    const triggers = entries.filter((e) => e.kind === 'trigger').map((e) => e.id);
    expect(triggers.sort()).toEqual([
      'event_refund_status_001',
      'event_scheduled_simple_001',
      'event_webhook_inbound_001',
    ]);
  });

  it('LIVE-010: builds the trigger node data the UI saves, including the inbound webhook type', async () => {
    const live = Catalog.withLive(await new LiveCatalogSource().load(identity()));

    const hook = live.resolve('event_webhook_inbound_001')!;
    expect(hook).toMatchObject({
      name: 'Inbound Webhook',
      category: 'cat_inbound_webhook',
      trigger: {
        category: 'cat_inbound_webhook',
        eventData: {
          event_id: 'event_webhook_inbound_001',
          event_type: 'INBOUND_WEBHOOK',
          category: 'cat_inbound_webhook',
          status: 'active',
        },
        triggerGroup: { group_id: 'group_webhook_001', name: 'inbound_webhook', icon: 'webhook' },
      },
    });
    // workflowsvc rejects trigger filter conditions, so a live trigger takes no configuration.
    expect(hook.configSchema.properties).toEqual({});
  });

  it('LIVE-011: builds the schedule trigger from its live fields, with required fields and allowed intervals', async () => {
    const live = Catalog.withLive(await new LiveCatalogSource().load(identity()));

    const schedule = live.resolve('event_scheduled_simple_001')!;
    expect(schedule.category).toBe('cat_scheduled');
    expect(schedule.configSchema.required).toEqual(['triggerInterval', 'intervalValue']);
    expect(schedule.configSchema.properties.triggerInterval).toMatchObject({
      type: 'string',
      enum: ['Days', 'Weeks', 'Months'],
    });
    expect(schedule.configSchema.properties.intervalValue.type).toBe('number');
    // displayName is saved on the trigger, not in scheduleConfig, and there is no cron trigger any more.
    expect(schedule.configSchema.properties.displayName).toBeUndefined();
    expect(live.resolve('schedule-trigger')).toBeUndefined();
  });

  it('LIVE-012: fails the whole load if the triggers cannot be read, rather than offering no triggers', async () => {
    failTriggers = true;
    await expect(new LiveCatalogSource().load(identity())).rejects.toThrow(/triggers\/categories/);
  });

  it('LIVE-013: a piece with no auth never needs a connection, even when the executor reports requireAuth true', async () => {
    codeReportsRequireAuth = true;
    const actions = pieceActions(await new LiveCatalogSource().load(identity()));

    expect(actions.find((e) => e.id === 'code.run_code')!.needsConnection).toBe(false);
    expect(actions.find((e) => e.id === 'whatsapp.sendMessage')!.needsConnection).toBe(true);
  });

  it('LIVE-014: a piece missing from the auth listing keeps the action\'s own flag, so a real connection is never hidden', async () => {
    codeReportsRequireAuth = true;
    authListing = [];
    const actions = pieceActions(await new LiveCatalogSource().load(identity()));

    expect(actions.find((e) => e.id === 'code.run_code')!.needsConnection).toBe(true);
    expect(actions.find((e) => e.id === 'whatsapp.sendMessage')!.needsConnection).toBe(true);
  });

  it('LIVE-015: fails the whole load if the auth listing cannot be read, rather than guessing connections', async () => {
    failAuth = true;
    await expect(new LiveCatalogSource().load(identity())).rejects.toThrow(/nodes\/auth/);
  });
});

import { describe, it, expect } from "vitest";
import { Catalog } from '../src/catalog/catalog.js';
import { CatalogEntry } from '../src/catalog/types.js';
import { toTriggerEntry } from '../src/catalog/live.js';
import { triggerNode } from '../src/ops/builders.js';
import { configureNode } from '../src/ops/configure.js';
import { emptyDsl } from '../src/dsl/types.js';
import { validate } from '../src/validate/validate.js';

// The saved shape of a live schedule trigger, checked through the real configure and validate code. The entry
// is built the same way the live loader builds it, from the fields workflowsvc serves.

const FIELDS = [
  {
    field_path: 'scheduleConfig.triggerInterval',
    data_type: 'dropdown',
    values: ['Days', 'Weeks', 'Months'],
    required: true,
  },
  { field_path: 'scheduleConfig.intervalValue', data_type: 'integer', values: null, required: true },
  { field_path: 'scheduleConfig.triggerAtHour', data_type: 'integer', values: null, required: false },
];

const scheduleEntry = (): CatalogEntry =>
  toTriggerEntry(
    { category_id: 'cat_scheduled' },
    { group_id: 'group_scheduled_001', name: 'scheduled', display_name: 'Scheduled', icon: 'clock' },
    {
      event_id: 'event_scheduled_simple_001',
      event_type: 'SCHEDULED_SIMPLE',
      display_name: 'Simple Schedule',
      status: 'active',
    },
    FIELDS,
  );

describe('live schedule trigger', () => {
  it('SCHED-001: configuring writes the interval into simple_schedule.scheduleConfig, as the canvas saves it', () => {
    const entry = scheduleEntry();
    const node = triggerNode('node_1', entry);

    configureNode(node, entry, { triggerInterval: 'Days', intervalValue: 1, triggerAtHour: 9 });

    expect(node.data.parameters!.eventData.simple_schedule).toEqual({
      event_type: 'SCHEDULED_SIMPLE',
      displayName: 'Simple Schedule',
      inputTemplate: null,
      scheduleConfig: { triggerInterval: 'Days', intervalValue: 1, triggerAtHour: 9 },
    });
    // The old cron shape must not be written.
    expect(node.data.parameters!.eventData.cron_schedule).toBeUndefined();
  });

  it('SCHED-002: a later configure changes only the given keys and keeps the rest', () => {
    const entry = scheduleEntry();
    const node = triggerNode('node_1', entry);
    configureNode(node, entry, { triggerInterval: 'Days', intervalValue: 1, triggerAtHour: 9 });

    configureNode(node, entry, { intervalValue: 2 });

    expect(node.data.parameters!.eventData.simple_schedule.scheduleConfig).toEqual({
      triggerInterval: 'Days',
      intervalValue: 2,
      triggerAtHour: 9,
    });
  });

  it('SCHED-003: rejects an interval the live trigger does not allow', () => {
    const entry = scheduleEntry();
    const node = triggerNode('node_1', entry);

    expect(() => configureNode(node, entry, { triggerInterval: 'Fortnights', intervalValue: 1 })).toThrow();
  });

  it('SCHED-004: validation warns about the required schedule fields that are still missing, from the live definition', () => {
    const entry = scheduleEntry();
    const catalog = Catalog.withLive([entry]);
    const dsl = emptyDsl('t');
    const node = triggerNode('node_1', entry);
    configureNode(node, entry, { triggerInterval: 'Days' });
    dsl.nodes = [node];

    const warnings = validate(dsl, catalog).warnings.filter((w) => w.code === 'MISSING_CONFIG');

    expect(warnings.map((w) => w.message).join(' ')).toContain('intervalValue');
    expect(warnings.map((w) => w.message).join(' ')).not.toContain('triggerInterval');
  });
});

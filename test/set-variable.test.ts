import { describe, it, expect } from "vitest";
import { Catalog } from '../src/catalog/catalog.js';
import { emptyDsl, NodeId, WorkflowDsl } from '../src/dsl/types.js';
import { validate } from '../src/validate/validate.js';
import { applyOperations } from '../src/engine.js';

// The editor opens every Set Variable value as text and crashes on anything else (a boolean saved by ChatGPT
// through the MCP made the node panel throw "value.split is not a function"). These run the real operation and
// validation code, so the guarantee holds on both routes a value can take: configure and a pasted DSL.

const catalog = Catalog.default();

const insertSetVariable = (variables: Record<string, unknown>) =>
  applyOperations(
    emptyDsl('t'),
    [
      {
        op: 'insert_node',
        nodeType: NodeId.SET_VARIABLE,
        anchor: { after: 'start' },
        config: { variables },
      } as never,
    ],
    catalog,
  );

const savedVariables = (dsl: WorkflowDsl) =>
  dsl.nodes.find((n) => n.data?.id === NodeId.SET_VARIABLE)!.executionInfo!.config.variables;

describe('Set Variable values', () => {
  it('SETVAR-001: stores booleans, numbers and null as text, so the editor can open them', () => {
    const r = insertSetVariable({ dryRun: true, autoRefundLimit: 500, note: 'x', unset: null });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(savedVariables(r.dsl)).toEqual({
        dryRun: 'true',
        autoRefundLimit: '500',
        note: 'x',
        unset: '',
      });
    }
  });

  it('SETVAR-002: leaves text values exactly as given, including empty text and spaces', () => {
    const r = insertSetVariable({ timezone: 'Asia/Kolkata', greeting: ' hello  world ', empty: '' });

    expect(r.ok && savedVariables(r.dsl)).toEqual({
      timezone: 'Asia/Kolkata',
      greeting: ' hello  world ',
      empty: '',
    });
  });

  it('SETVAR-003: refuses an object or array, naming the variable and how to pass it', () => {
    const asObject = insertSetVariable({ refundResult: { wouldRefund: 100 } });
    const asArray = insertSetVariable({ ids: [1, 2] });

    for (const [r, name] of [
      [asObject, 'refundResult'],
      [asArray, 'ids'],
    ] as const) {
      expect(r.ok).toBe(false);
      if (r.ok === false) {
        expect(r.errors[0].message).toContain(`'${name}' must be text`);
        expect(r.errors[0].message).toContain('quoted JSON string');
      }
    }
  });

  it('SETVAR-004: validation errors on a non-text value that arrived through a pasted DSL', () => {
    const ok = insertSetVariable({ dryRun: 'true' });
    if (!ok.ok) throw new Error('setup failed');
    const dsl = ok.dsl;
    dsl.nodes.find((n) => n.data?.id === NodeId.SET_VARIABLE)!.executionInfo!.config.variables.dryRun = true;

    const result = validate(dsl, catalog);

    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.map((e) => e.message).join(' ')).toContain("Variable 'dryRun'");
    expect(result.errors.map((e) => e.message).join(' ')).toContain('must be a string (found boolean)');
  });

  it('SETVAR-005: accepts text values with no error', () => {
    const ok = insertSetVariable({ dryRun: 'true' });
    if (!ok.ok) throw new Error('setup failed');

    expect(validate(ok.dsl, catalog).errors).toEqual([]);
  });
});

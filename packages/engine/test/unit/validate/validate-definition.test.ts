import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function definition(overrides: Record<string, unknown>): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_test',
    name: 'Test',
    trigger: { type: 'manual' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'n1',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

function errorCodes(def: WorkflowDefinition): string[] {
  const result = validateDefinition(def, catalog);
  return result.ok ? [] : result.errors.map((e) => e.code);
}

const notify = { channel: 'chat', to: '#x', message: 'hi' };

describe('validateDefinition', () => {
  it('REQ-003: accepts every seed with no errors and no warnings', () => {
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(validateDefinition(seed, catalog), seed.id).toEqual({ ok: true, warnings: [] });
    }
  });

  it('REQ-003: accepts a backward jump, so wf_runaway publishes', () => {
    const runaway = loadSeedWorkflows(readPackJson('seed_workflows.json')).find(
      (s) => s.id === 'wf_runaway',
    );
    expect(runaway).toBeDefined();
    if (runaway) expect(validateDefinition(runaway, catalog).ok).toBe(true);
    const loop = definition({
      nodes: [
        { id: 'n1', type: 'delay', params: { seconds: 1 }, next: 'n2' },
        { id: 'n2', type: 'delay', params: { seconds: 1 }, next: 'n1' },
      ],
    });
    expect(validateDefinition(loop, catalog).ok).toBe(true);
  });

  it('REQ-003: gives the smoke test cases distinct codes', () => {
    const unknownType = errorCodes(
      definition({ nodes: [{ id: 'n1', type: 'teleport', params: {}, next: null }] }),
    );
    const missingParam = errorCodes(
      definition({
        nodes: [{ id: 'n1', type: 'notify', params: { channel: 'chat' }, next: null }],
      }),
    );
    const danglingNext = errorCodes(
      definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: 1 }, next: 'ghost' }] }),
    );
    expect(unknownType).toEqual(['invalid_node_type']);
    expect(missingParam).toEqual(['missing_required_param', 'missing_required_param']);
    expect(danglingNext).toEqual(['dangling_reference']);
  });

  it('REQ-071: an unknown node type with no params gets invalid_node_type, not a schema error', () => {
    expect(errorCodes(definition({ nodes: [{ id: 'n1', type: 'teleport', next: null }] }))).toEqual(
      ['invalid_node_type'],
    );
  });

  it('REQ-003: rejects a dangling entry and dangling branches', () => {
    expect(errorCodes(definition({ entry: 'ghost' }))).toEqual(['dangling_entry']);
    expect(errorCodes(definition({ entry: '', nodes: [] }))).toEqual(['dangling_entry']);
    const cond = definition({
      nodes: [
        {
          id: 'n1',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'ghost',
          on_false: null,
        },
      ],
    });
    const result = validateDefinition(cond, catalog);
    const errors = result.ok ? [] : result.errors;
    expect(errors.map((e) => [e.code, e.path])).toEqual([
      ['dangling_reference', 'nodes.0.on_true'],
    ]);
    expect(errors.map((e) => e.message).join()).toContain('ghost');
  });

  it('REQ-003: rejects a missing param on a node that has no params object', () => {
    expect(errorCodes(definition({ nodes: [{ id: 'n1', type: 'delay', next: null }] }))).toEqual([
      'missing_required_param',
    ]);
  });

  it('REQ-003: rejects a bad enum value, a wrong param type and an unknown param', () => {
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'notify', params: { ...notify, channel: 'sms' }, next: null }],
        }),
      ),
    ).toEqual(['invalid_enum_value']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: '5' }, next: null }] }),
      ),
    ).toEqual(['invalid_param_type']);
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'delay', params: { seconds: 5, jitter: 1 }, next: null }],
        }),
      ),
    ).toEqual(['unknown_param']);
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'http_request',
              params: { method: 'GET', url: 'http://x', headers: [] },
              next: null,
            },
          ],
        }),
      ),
    ).toEqual(['invalid_param_type']);
  });

  it('REQ-003: treats an empty required string as missing and a negative number as invalid', () => {
    expect(
      errorCodes(
        definition({
          nodes: [
            { id: 'n1', type: 'http_request', params: { method: 'GET', url: ' ' }, next: null },
          ],
        }),
      ),
    ).toEqual(['missing_required_param']);
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'order_action',
              params: { action: 'refund', order_id: '' },
              next: null,
            },
          ],
        }),
      ),
    ).toEqual(['missing_required_param']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: -5 }, next: null }] }),
      ),
    ).toEqual(['invalid_param_type']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: 0 }, next: null }] }),
      ),
    ).toEqual([]);
  });

  it('REQ-003: rejects an output_schema that does not compile', () => {
    const ai = (schema: unknown): WorkflowDefinition =>
      definition({
        nodes: [
          { id: 'n1', type: 'ai', params: { prompt: 'p', output_schema: schema }, next: null },
        ],
      });
    expect(errorCodes(ai({ type: 'object', properties: { c: { enum: ['a'] } } }))).toEqual([]);
    expect(errorCodes(ai({ type: 'objekt' }))).toEqual(['invalid_output_schema']);
    expect(errorCodes(ai({ type: 'object', requried: ['c'] }))).toEqual(['invalid_output_schema']);
    // An async validator returns a Promise, which would read as valid (D-085).
    expect(errorCodes(ai({ $async: true, type: 'object' }))).toEqual(['invalid_output_schema']);
  });

  it('REQ-003: rejects duplicate node ids and edges a node type cannot have', () => {
    expect(
      errorCodes(
        definition({
          nodes: [
            { id: 'n1', type: 'delay', params: { seconds: 1 }, next: null },
            { id: 'n1', type: 'delay', params: { seconds: 1 }, next: null },
          ],
        }),
      ),
    ).toEqual(['duplicate_node_id']);
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'notify', params: notify, next: null, on_true: null }],
        }),
      ),
    ).toEqual(['invalid_edge']);
    const condParams = { left: '1', op: 'equals', right: '1' };
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'condition',
              params: condParams,
              next: null,
              on_true: null,
              on_false: null,
            },
          ],
        }),
      ),
    ).toEqual(['invalid_edge']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'condition', params: condParams, on_true: null }] }),
      ),
    ).toEqual(['invalid_edge']);
  });

  it('REQ-003: checks the trigger against the catalog', () => {
    expect(errorCodes(definition({ trigger: { type: 'carrier_pigeon' } }))).toEqual([
      'invalid_trigger_type',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook' } }))).toEqual([
      'missing_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook', secret: '' } }))).toEqual([
      'missing_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'manual', secret: 's' } }))).toEqual([
      'unknown_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook', secret: 's' } }))).toEqual([]);
  });

  it('REQ-003: accepts a schedule trigger with a five-field cron and rejects any other cron', () => {
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * * MON' } }))).toEqual(
      [],
    );
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '*/5 * * * *' } }))).toEqual(
      [],
    );
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * *' } }))).toEqual([
      'invalid_cron',
    ]);
    expect(
      errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * * 1; rm' } })),
    ).toEqual(['invalid_cron']);
  });

  it('REQ-003: reports every problem, with the first one first', () => {
    const result = validateDefinition(
      definition({
        trigger: { type: 'webhook' },
        entry: 'ghost',
        nodes: [{ id: 'n1', type: 'teleport', params: {}, next: 'nowhere' }],
      }),
      catalog,
    );
    expect(result.ok ? [] : result.errors.map((e) => [e.code, e.path])).toEqual([
      ['missing_trigger_config', 'trigger.secret'],
      ['dangling_entry', 'entry'],
      ['invalid_node_type', 'nodes.0.type'],
      ['dangling_reference', 'nodes.0.next'],
    ]);
  });

  it('REQ-003: warns, without rejecting, when a sensitive node is reachable with no approval before it', () => {
    const refund = { action: 'refund', order_id: 'o1' };
    const ungated = validateDefinition(
      definition({ nodes: [{ id: 'n1', type: 'order_action', params: refund, next: null }] }),
      catalog,
    );
    expect(ungated.ok).toBe(true);
    expect(ungated.warnings.map((w) => [w.code, w.path])).toEqual([
      ['approval_path_missing', 'nodes.0'],
    ]);
    expect(ungated.warnings[0]?.message).toContain('n1');

    const gatedOnOneBranch = definition({
      nodes: [
        {
          id: 'n1',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'gate',
          on_false: 'pay',
        },
        { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
        { id: 'pay', type: 'order_action', params: refund, next: null },
      ],
    });
    expect(validateDefinition(gatedOnOneBranch, catalog)).toMatchObject({
      ok: true,
      warnings: [{ path: 'nodes.2' }],
    });

    const unreachable = definition({
      nodes: [
        { id: 'n1', type: 'notify', params: notify, next: null },
        { id: 'pay', type: 'order_action', params: refund, next: null },
      ],
    });
    expect(validateDefinition(unreachable, catalog)).toEqual({ ok: true, warnings: [] });
  });
});

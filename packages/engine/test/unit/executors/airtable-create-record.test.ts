import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  airtableCreateRecordExecutor,
  fieldsProblem,
} from '../../../src/executors/airtable-create-record.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const AUTH = { authorization: { $connection: 'airtable_pat' } };
const BASE = 'appAbCdEfGhIjKlMn';

function definition(params: Record<string, unknown>): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_airtable',
    name: 'Airtable',
    trigger: { type: 'manual' },
    entry: 'save',
    limits: { max_steps: 5 },
    nodes: [{ id: 'save', type: 'airtable_create_record', params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function planned(params: Record<string, unknown>, body: unknown = {}): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_1',
    definition: definition(params),
    catalog: pack,
    extension,
    stepsExecuted: 2,
    currentNodeId: 'save',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

// What the worker hands the executor once it has opened the connection.
const opened = (step: PlannedStep): PlannedStep => ({
  ...step,
  input: { ...step.input, auth: { authorization: 'Bearer patTest.secret' } },
});

const created = {
  status: 200,
  body: { id: 'recAbC123', createdTime: '2026-12-08T04:00:00.000Z', fields: {} },
  replayed: false,
};

const params = (fields: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  base_id: BASE,
  table: 'Leads',
  fields,
  ...more,
});

describe('airtable_create_record step', () => {
  it('REQ-473: creates the rendered record with typecast off, as a side effect with the step key', async () => {
    const step = planned(
      params({ Email: '{{trigger.body.email}}', Score: '{{trigger.body.score}}', Tags: ['new'] }),
      { email: 'ada@example.com', score: 42 },
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer(created);
    const result = await airtableCreateRecordExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: `https://api.airtable.com/v0/${BASE}/Leads`,
        headers: { authorization: 'Bearer patTest.secret' },
        body: {
          fields: { Email: 'ada@example.com', Score: 42, Tags: ['new'] },
          typecast: false,
        },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { record_id: 'recAbC123', created_time: '2026-12-08T04:00:00.000Z' },
      attempts: [{ kind: 'http_call', status: 200, replayed: false }],
    });
  });

  it('REQ-473: a table name is encoded whole into the path, so it never reaches another endpoint', async () => {
    const client = new FakeSideEffectClient().answer(created);
    await airtableCreateRecordExecutor({ client }).execute(
      opened(planned(params({ A: 1 }, { table: '../../meta/bases?x=1 #Q1' }))),
      ctx,
    );
    expect(client.requests[0]?.url).toBe(
      `https://api.airtable.com/v0/${BASE}/${encodeURIComponent('../../meta/bases?x=1 #Q1')}`,
    );
  });

  it('REQ-473: a bad base id, table or fields sends nothing', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [params({ A: 1 }, { base_id: '{{trigger.body.bad}}' }), 'base_id is not'],
      [params({ A: 1 }, { table: '{{trigger.body.blank}}' }), 'table is not'],
      [params({ A: 1 }, { table: '{{trigger.body.dots}}' }), 'table is not'],
      [params({ A: 1 }, { table: '{{trigger.body.long}}' }), 'table is not'],
      [params('{{trigger.body.list}}'), 'fields is not an object'],
      [params({ A: '{{trigger.body.big}}' }), 'fields is over 1000000 characters'],
    ];
    for (const [p, message] of cases) {
      const client = new FakeSideEffectClient();
      const result = await airtableCreateRecordExecutor({ client }).execute(
        opened(
          planned(p, {
            bad: 'appShort',
            blank: ' ',
            dots: '..',
            long: 't'.repeat(256),
            list: [1],
            big: 'x'.repeat(1_000_001),
          }),
        ),
        ctx,
      );
      expect(result, message).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_params' },
      });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    expect(fieldsProblem({})).toBe('fields is empty');
    expect(
      fieldsProblem(
        Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${String(i)}`, i])),
      ),
    ).toContain('more than 200');
  });

  it('REQ-473: only a 429 or 503 is retried; a timeout or another 5xx may have created the record, so it fails', async () => {
    const run = async (err: UpstreamError) =>
      airtableCreateRecordExecutor({ client: new FakeSideEffectClient().answer(err) }).execute(
        opened(planned(params({ A: 1 }))),
        ctx,
      );
    const http = (status: number, cls: 'transient' | 'permanent' = 'transient') =>
      new UpstreamError('upstream_http', cls, `HTTP ${String(status)}`, {
        status,
        body: { error: { type: 'X' } },
      });
    expect(await run(http(429))).toMatchObject({ class: 'transient' });
    expect(await run(http(503))).toMatchObject({ class: 'transient' });
    expect(await run(http(502))).toMatchObject({ class: 'permanent', error: { status: 502 } });
    expect(await run(http(422, 'permanent'))).toMatchObject({
      class: 'permanent',
      error: { code: 'upstream_http', status: 422 },
    });
    expect(
      await run(new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out')),
    ).toMatchObject({ class: 'permanent', error: { code: 'upstream_timeout' } });
  });

  it('REQ-473: an answer without the record id is invalid, and without a credential nothing is sent', async () => {
    const odd = await airtableCreateRecordExecutor({
      client: new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false }),
    }).execute(opened(planned(params({ A: 1 }))), ctx);
    expect(odd).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    const client = new FakeSideEffectClient();
    const none = await airtableCreateRecordExecutor({ client }).execute(
      planned(params({ A: 1 })),
      ctx,
    );
    expect(none).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(client.requests).toEqual([]);
  });
});

describe('airtable_create_record publish checks', () => {
  const errors = (p: Record<string, unknown>, connections = true) => {
    const res = validateDefinition(definition(p), pack, { extension, connections });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };

  it('REQ-473: publish needs one auth reference, an Airtable base id, a table and field names', () => {
    expect(errors(params({ Email: '{{trigger.body.e}}', Tags: ['a'], Done: true }))).toEqual([]);
    expect(errors({ ...params({ A: 1 }), auth: { authorization: 'Bearer pat' } })).toEqual([
      expect.arrayContaining(['invalid_connection_ref', 'nodes.0.params.auth.authorization']),
    ]);
    expect(errors({ ...params({ A: 1 }), auth: { 'x-api-key': { $connection: 'p' } } })).toEqual([
      [
        'invalid_connection_ref',
        'nodes.0.params.auth',
        'airtable_create_record sends one credential, as auth.authorization from a bearer connection holding a personal access token',
      ],
    ]);
    expect(errors(params({ A: 1 }, { base_id: 'base1' })).map((e) => e[1])).toEqual([
      'nodes.0.params.base_id',
    ]);
    expect(errors(params({ A: 1 }, { table: 'a\u0001b' })).map((e) => e[1])).toEqual([
      'nodes.0.params.table',
    ]);
    expect(errors(params({})).map((e) => e[1])).toEqual(['nodes.0.params.fields']);
    expect(errors(params({ ' ': 1 })).map((e) => e[1])).toEqual(['nodes.0.params.fields']);
    expect(errors(params({ ['f'.repeat(256)]: 1 })).map((e) => e[1])).toEqual([
      'nodes.0.params.fields',
    ]);
    expect(errors(params({ A: 1 }, { table: '.' })).map((e) => e[1])).toEqual([
      'nodes.0.params.table',
    ]);
    expect(errors(params({ A: { $connection: 'airtable_pat' } })).map((e) => e[1])).toContain(
      'nodes.0.params.fields.A',
    );
    expect(
      errors(params({ A: 1 }, { base_id: '{{trigger.body.base}}', table: '{{trigger.body.t}}' })),
    ).toEqual([]);
  });

  it('REQ-473: a run pins the connection and needs the airtable_record_step feature', () => {
    const def = definition(params({ A: 1 }));
    expect(definitionConnectionNames(def)).toEqual(['airtable_pat']);
    expect(requiredFeatures({ snapshot: def })).toContain('airtable_record_step');
  });
});

import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  airtableFindRecordsExecutor,
  airtableUpdateRecordExecutor,
  airtableMatch,
  matchFormula,
} from '../../../src/executors/airtable-find-update.js';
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

function definition(
  params: Record<string, unknown>,
  type = 'airtable_find_records',
): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_airtable',
    name: 'Airtable',
    trigger: { type: 'manual' },
    entry: 'save',
    limits: { max_steps: 5 },
    nodes: [{ id: 'save', type, params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function planned(
  params: Record<string, unknown>,
  body: unknown = {},
  type = 'airtable_find_records',
): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_1',
    definition: definition(params, type),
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

const REC = 'recAbCdEfGhIjKlMn';
const listed = (records: unknown[]) => ({ status: 200, body: { records }, replayed: false });
const rec = (id: string, fields: Record<string, unknown>) => ({
  id,
  createdTime: '2026-12-08T04:00:00.000Z',
  fields,
});
const find = (match: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  base_id: BASE,
  table: 'Leads',
  match,
  ...more,
});
const update = (fields: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  base_id: BASE,
  table: 'Leads',
  record_id: REC,
  fields,
  ...more,
});

describe('airtable_find_records step', () => {
  it('REQ-473: lists the records whose fields equal the match, as a read with no step key', async () => {
    const step = planned(
      find({ Email: '{{trigger.body.email}}', Score: '{{trigger.body.score}}' }, { limit: 5 }),
      {
        email: 'ada@example.com',
        score: 42,
      },
    );
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    const client = new FakeSideEffectClient().answer(
      listed([rec(REC, { Email: 'ada@example.com', Score: 42 })]),
    );
    const result = await airtableFindRecordsExecutor({ client }).execute(opened(step), ctx);
    const sent = client.requests[0];
    expect(sent?.method).toBe('GET');
    expect(sent?.idempotencyKey).toBeUndefined();
    const url = new URL(sent?.url ?? '');
    expect(url.origin + url.pathname).toBe(`https://api.airtable.com/v0/${BASE}/Leads`);
    expect(url.searchParams.get('filterByFormula')).toBe(
      'AND({Email}="ada@example.com",{Score}=42)',
    );
    expect(url.searchParams.get('pageSize')).toBe('100');
    expect(url.searchParams.get('maxRecords')).toBeNull();
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        count: 1,
        truncated: false,
        records: [{ id: REC, created_time: '2026-12-08T04:00:00.000Z', fields: { Score: 42 } }],
      },
    });
  });

  it('REQ-473: a value is quoted in the formula, and a record that is not an exact match is dropped', async () => {
    expect(matchFormula([['Name', 'a"),TRUE(),("\\']])).toBe('{Name}="a\\"),TRUE(),(\\"\\\\"');
    expect(matchFormula([['Done', false]])).toBe('{Done}=FALSE()');
    // Even if a crafted value widened Airtable's filter, only exact matches come back.
    const client = new FakeSideEffectClient().answer(
      listed([
        rec('recAAAAAAAAAAAAAA', { Name: 'other' }),
        rec('recBBBBBBBBBBBBBB', { Name: 'a"),TRUE(),("' }),
        rec('recCCCCCCCCCCCCCC', { Name: 'A"),TRUE(),("' }),
      ]),
    );
    const result = await airtableFindRecordsExecutor({ client }).execute(
      opened(planned(find({ Name: '{{trigger.body.name}}' }), { name: 'a"),TRUE(),("' })),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, records: [{ id: 'recBBBBBBBBBBBBBB' }] },
    });
  });

  it('REQ-473: an empty field matches "" or false, since Airtable leaves empty fields out', async () => {
    const client = new FakeSideEffectClient().answer(listed([rec(REC, {})]));
    const result = await airtableFindRecordsExecutor({ client }).execute(
      opened(planned(find({ Notes: '', Done: false }))),
      ctx,
    );
    expect(result).toMatchObject({ output: { count: 1 } });
  });

  it('REQ-473: near misses never use up the limit, and truncated says when more than a page matched', async () => {
    const near = [1, 2, 3].map((i) =>
      rec(`recNEAR${String(i).repeat(10)}`, { Email: 'BOB@x.com' }),
    );
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { records: [...near, rec(REC, { Email: 'bob@x.com' })], offset: 'itrNext/rec1' },
      replayed: false,
    });
    const result = await airtableFindRecordsExecutor({ client }).execute(
      opened(planned(find({ Email: 'bob@x.com' }, { limit: 1 }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, truncated: true, records: [{ id: REC }] },
    });
  });

  it('REQ-473: false matches only an unticked or empty field, never another value', async () => {
    const client = new FakeSideEffectClient().answer(
      listed([
        rec('recAAAAAAAAAAAAAA', { Archived: 'open' }),
        rec('recBBBBBBBBBBBBBB', { Archived: 0 }),
        rec('recDDDDDDDDDDDDDD', { Archived: {} }),
        rec('recCCCCCCCCCCCCCC', {}),
      ]),
    );
    const result = await airtableFindRecordsExecutor({ client }).execute(
      opened(planned(find({ Archived: false }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, records: [{ id: 'recCCCCCCCCCCCCCC' }] },
    });
  });

  it('REQ-473: a bad match or limit sends nothing, and a failed read is retried like any read', async () => {
    for (const [p, message] of [
      [find({ '{x}': 'a' }), 'formula can hold'],
      [find({ 'a\\': 'a' }), 'formula can hold'],
      [find({ A: '{{trigger.body.huge}}' }), "can't hold as written"],
      [find({ A: '{{trigger.body.obj}}' }), 'is not text, a number'],
      [find({ A: '{{trigger.body.cr}}' }), 'carriage return'],
      [find({ A: 'a' }, { limit: 101 }), 'limit is not'],
      [find({}), 'match is empty'],
    ] as const) {
      const client = new FakeSideEffectClient();
      const result = await airtableFindRecordsExecutor({ client }).execute(
        opened(planned(p, { obj: { a: 1 }, cr: 'a\rb', huge: 1e21 })),
        ctx,
      );
      expect(result, message).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    const timeout = await airtableFindRecordsExecutor({
      client: new FakeSideEffectClient().answer(
        new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out'),
      ),
    }).execute(opened(planned(find({ A: 'a' }))), ctx);
    expect(timeout).toMatchObject({ class: 'transient' });
  });
  it('REQ-473: a match holds 1 to 10 formula-safe names, each with text, a plain number or true/false', () => {
    const matchProblem = (match: unknown): string | null => {
      const checked = airtableMatch(match);
      return checked.ok ? null : checked.message;
    };
    expect(matchProblem(['Name'])).toBe('match is not an object');
    expect(matchProblem({})).toBe('match is empty');
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`F${String(i)}`, 1]));
    expect(matchProblem(eleven)).toBe('match has more than 10 fields');
    expect(matchProblem({ 'a{b}': 'x' })).toBe('match.a{b} is not a field name a formula can hold');
    expect(matchProblem({ Name: 'x'.repeat(1001) })).toBe('match.Name is over 1000 characters');
    expect(matchProblem({ Name: 'a\rb' })).toBe(
      "match.Name holds a carriage return, which Airtable can't match",
    );
    for (const n of [Number.NaN, 1e21, 1e-7])
      expect(matchProblem({ Score: n })).toBe(
        "match.Score is a number a formula can't hold as written",
      );
    expect(matchProblem({ Tags: ['a'] })).toBe('match.Tags is not text, a number or true/false');
    expect(matchProblem({ Name: 'Ada', Score: 0, Big: 12.5, Done: true })).toBeNull();
    expect(
      matchFormula([
        ['Score', 0],
        ['Done', true],
      ]),
    ).toBe('AND({Score}=0,{Done}=TRUE())');
  });

  it('REQ-473: an answer without records or a record id fails, and malformed records are skipped', async () => {
    const findStep = opened(planned(find({ Name: 'Ada' })));
    const run = (
      step: PlannedStep,
      answer: { status: number; body: unknown; replayed: boolean },
      kind: 'find' | 'update',
    ) => {
      const client = new FakeSideEffectClient().answer(answer);
      const executor =
        kind === 'find'
          ? airtableFindRecordsExecutor({ client })
          : airtableUpdateRecordExecutor({ client });
      return executor.execute(step, ctx);
    };
    expect(await run(findStep, { status: 200, body: {}, replayed: false }, 'find')).toMatchObject({
      kind: 'failed',
      error: { code: 'upstream_invalid_response' },
    });
    const skipped = await run(
      findStep,
      listed([
        'x',
        { id: 1, fields: {} },
        { id: 'recX', fields: [] },
        { id: REC, fields: { Name: 'Ada' } },
      ]),
      'find',
    );
    expect(skipped).toMatchObject({
      kind: 'succeeded',
      output: { records: [{ id: REC, created_time: '', fields: { Name: 'Ada' } }], count: 1 },
    });
    const updateStep = {
      ...opened(planned(update({ Status: 'Won' }), {}, 'airtable_update_record')),
      idempotencyKey: null,
    };
    expect(
      await run(updateStep, { status: 200, body: { id: '' }, replayed: false }, 'update'),
    ).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    const plain = { ...findStep, input: { ...findStep.input, auth: 'Bearer patTest.secret' } };
    expect(await run(plain, listed([]), 'find')).toMatchObject({
      kind: 'failed',
      error: { code: 'connection_unusable' },
    });
  });
});

describe('airtable_update_record step', () => {
  it('REQ-473: sets the fields on one record with PATCH and typecast off, as a side effect with the step key', async () => {
    const step = planned(
      update({ Status: '{{trigger.body.status}}', Score: 7 }),
      { status: 'Done' },
      'airtable_update_record',
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { id: REC, fields: {} },
      replayed: false,
    });
    const result = await airtableUpdateRecordExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'PATCH',
        url: `https://api.airtable.com/v0/${BASE}/Leads/${REC}`,
        headers: { authorization: 'Bearer patTest.secret' },
        body: { fields: { Status: 'Done', Score: 7 }, typecast: false },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({ kind: 'succeeded', output: { record_id: REC } });
  });

  it('REQ-473: setting the same values again is harmless, so a timeout or 5xx is retried', async () => {
    const run = async (err: UpstreamError) =>
      airtableUpdateRecordExecutor({ client: new FakeSideEffectClient().answer(err) }).execute(
        opened(planned(update({ A: 1 }), {}, 'airtable_update_record')),
        ctx,
      );
    expect(
      await run(new UpstreamError('upstream_timeout', 'transient', 'timed out')),
    ).toMatchObject({ class: 'transient' });
    expect(
      await run(new UpstreamError('upstream_http', 'transient', 'HTTP 502', { status: 502 })),
    ).toMatchObject({ class: 'transient' });
  });

  it('REQ-473: a bad record id sends nothing', async () => {
    const client = new FakeSideEffectClient();
    const result = await airtableUpdateRecordExecutor({ client }).execute(
      opened(
        planned(
          update({ A: 1 }, { record_id: '{{trigger.body.id}}' }),
          { id: '../x' },
          'airtable_update_record',
        ),
      ),
      ctx,
    );
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
    expect(client.requests).toEqual([]);
  });
});

describe('airtable find and update edge cases', () => {
  const answered = (body: unknown) =>
    new FakeSideEffectClient().answer({ status: 200, body, replayed: false });

  it('REQ-473: every bad input to a find fails before the send', async () => {
    for (const [p, message] of [
      [find('Email'), 'match is not an object'],
      [
        find(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`F${String(i)}`, 'a']))),
        'more than 10',
      ],
      [find({ A: 'x'.repeat(1001) }), 'over 1000'],
      [find({ A: 'a' }, { base_id: '{{trigger.body.obj}}' }), 'base_id'],
      [find({ A: 'a' }, { base_id: 'appShort' }), 'base_id'],
      [find({ A: 'a' }, { table: '{{trigger.body.ctl}}' }), 'table'],
    ] as const) {
      const client = new FakeSideEffectClient();
      const result = await airtableFindRecordsExecutor({ client }).execute(
        opened(planned(p, { obj: { a: 1 }, ctl: 'a\u0001b' })),
        ctx,
      );
      expect(result, message).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    const client = new FakeSideEffectClient();
    expect(
      await airtableFindRecordsExecutor({ client }).execute(planned(find({ A: 'a' })), ctx),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    // Params render to text; a list reaching the step anyway is refused by name, not as empty.
    const step = opened(planned(find({ A: 'a' })));
    for (const key of ['base_id', 'table'])
      expect(
        await airtableFindRecordsExecutor({ client }).execute(
          { ...step, input: { ...step.input, [key]: [] } },
          ctx,
        ),
      ).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
    expect(client.requests).toEqual([]);
  });

  it('REQ-473: true matches only a ticked box, and malformed records or answers never match', async () => {
    expect(matchFormula([['Done', true]])).toBe('{Done}=TRUE()');
    const result = await airtableFindRecordsExecutor({
      client: answered({
        records: [
          'x',
          { fields: { Done: true } },
          { id: 'recAAAAAAAAAAAAAA', fields: 'x' },
          rec('recBBBBBBBBBBBBBB', { Done: 'true' }),
          { id: 'recCCCCCCCCCCCCCC', fields: { Done: true } },
        ],
      }),
    }).execute(opened(planned(find({ Done: true }))), ctx);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, records: [{ id: 'recCCCCCCCCCCCCCC', created_time: '' }] },
    });
    expect(
      await airtableFindRecordsExecutor({ client: answered('x') }).execute(
        opened(planned(find({ A: 'a' }))),
        ctx,
      ),
    ).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
  });

  it('REQ-473: every bad input to an update fails before the send, and a bad answer fails loudly', async () => {
    const step = planned(update({ A: 1 }), {}, 'airtable_update_record');
    for (const input of [{ record_id: [] }, { table: 'a\u0001b' }, { fields: {} }]) {
      const client = new FakeSideEffectClient();
      const result = await airtableUpdateRecordExecutor({ client }).execute(
        { ...opened(step), input: { ...opened(step).input, ...input } },
        ctx,
      );
      expect(result).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(client.requests).toEqual([]);
    }
    expect(
      await airtableUpdateRecordExecutor({ client: new FakeSideEffectClient() }).execute(step, ctx),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    for (const body of ['x', { id: '' }])
      expect(
        await airtableUpdateRecordExecutor({ client: answered(body) }).execute(opened(step), ctx),
      ).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    // A step planned without a key sends none rather than "null".
    const keyless = answered({ id: REC });
    await airtableUpdateRecordExecutor({ client: keyless }).execute(
      { ...opened(step), idempotencyKey: null },
      ctx,
    );
    expect(keyless.requests[0]?.idempotencyKey).toBeUndefined();
  });
});

describe('airtable find and update publish checks', () => {
  const errors = (p: Record<string, unknown>, type: string) => {
    const res = validateDefinition(definition(p, type), pack, { extension, connections: true });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };
  const paths = (p: Record<string, unknown>, type: string) => errors(p, type).map((e) => e[1]);

  it('REQ-473: publish checks the match names, the limit, the record id and the credential', () => {
    expect(
      errors(
        find({ Email: '{{trigger.body.e}}', Done: true }, { limit: 20 }),
        'airtable_find_records',
      ),
    ).toEqual([]);
    expect(paths(find({ '{x}': 1 }), 'airtable_find_records')).toEqual(['nodes.0.params.match']);
    expect(paths(find({ A: [1] }), 'airtable_find_records')).toEqual(['nodes.0.params.match.A']);
    expect(paths(find({ A: 1 }, { limit: 0 }), 'airtable_find_records')).toEqual([
      'nodes.0.params.limit',
    ]);
    expect(paths(find({ A: 1 }, { base_id: 'x' }), 'airtable_find_records')).toEqual([
      'nodes.0.params.base_id',
    ]);
    expect(errors(update({ A: 1 }), 'airtable_update_record')).toEqual([]);
    expect(paths(update({ A: 1 }, { record_id: 'rec1' }), 'airtable_update_record')).toEqual([
      'nodes.0.params.record_id',
    ]);
    expect(
      paths({ ...update({ A: 1 }), auth: { authorization: 'Bearer x' } }, 'airtable_update_record'),
    ).toEqual(['nodes.0.params.auth.authorization']);
  });

  it('REQ-473: a run pins the connection and needs the airtable_find_update_steps feature', () => {
    for (const [p, type] of [
      [find({ A: 1 }), 'airtable_find_records'],
      [update({ A: 1 }), 'airtable_update_record'],
    ] as const) {
      const def = definition(p, type);
      expect(definitionConnectionNames(def)).toEqual(['airtable_pat']);
      expect(requiredFeatures({ snapshot: def })).toContain('airtable_find_update_steps');
    }
  });
});

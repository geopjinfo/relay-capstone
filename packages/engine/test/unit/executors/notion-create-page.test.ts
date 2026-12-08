import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  notionCreatePageExecutor,
  notionProperties,
  NOTION_VERSION,
} from '../../../src/executors/notion-create-page.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const AUTH = { authorization: { $connection: 'notion' } };
const SOURCE = '248104cd-477e-80af-bc30-000bd28de8f9';

function definition(params: Record<string, unknown>): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_notion',
    name: 'Notion',
    trigger: { type: 'manual' },
    entry: 'page',
    limits: { max_steps: 5 },
    nodes: [{ id: 'page', type: 'notion_create_page', params, next: null }],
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
    currentNodeId: 'page',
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
  input: { ...step.input, auth: { authorization: 'Bearer ntn_test' } },
});

const created = {
  status: 200,
  body: { object: 'page', id: 'page-1', url: 'https://www.notion.so/Page-1' },
  replayed: false,
};

const params = (properties: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  data_source_id: SOURCE,
  properties,
  ...more,
});

describe('notion_create_page step', () => {
  it('REQ-473: creates a page in the data source from the shorthand, pinned to one version, with the step key', async () => {
    const step = planned(
      params({
        Name: { title: 'Ticket {{trigger.body.id}}' },
        Score: { number: '{{trigger.body.score}}' },
        Done: { checkbox: false },
        Tags: { multi_select: ['new', '{{trigger.body.tag}}'] },
        Status: { status: 'Open' },
        Due: { date: '2026-12-09' },
        Link: { url: '' },
      }),
      { id: 'T-1', score: 3, tag: 'vip' },
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer(created);
    const result = await notionCreatePageExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: 'https://api.notion.com/v1/pages',
        headers: { authorization: 'Bearer ntn_test', 'notion-version': NOTION_VERSION },
        body: {
          parent: { type: 'data_source_id', data_source_id: SOURCE },
          properties: {
            Name: { title: [{ type: 'text', text: { content: 'Ticket T-1' } }] },
            Score: { number: 3 },
            Done: { checkbox: false },
            Tags: { multi_select: [{ name: 'new' }, { name: 'vip' }] },
            Status: { status: { name: 'Open' } },
            Due: { date: { start: '2026-12-09' } },
            Link: { url: null },
          },
        },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { page_id: 'page-1', url: 'https://www.notion.so/Page-1' },
    });
  });

  it('REQ-473: long text is split into 2,000-character items, up to 200,000', () => {
    const r = notionProperties({ Notes: { rich_text: 'x'.repeat(4_500) } });
    expect(r.ok && r.value['Notes']).toEqual({
      rich_text: [
        { type: 'text', text: { content: 'x'.repeat(2_000) } },
        { type: 'text', text: { content: 'x'.repeat(2_000) } },
        { type: 'text', text: { content: 'x'.repeat(500) } },
      ],
    });
    expect(notionProperties({ Notes: { rich_text: 'x'.repeat(200_001) } })).toMatchObject({
      ok: false,
    });
  });

  it('REQ-473: an empty value clears its property, and a property named __proto__ stays a property', () => {
    const r = notionProperties({
      S: { select: '' },
      St: { status: '' },
      D: { date: '' },
      E: { email: '' },
      P: { phone_number: '' },
      N: { number: '' },
      M: { multi_select: [] },
      T: { rich_text: '' },
      ['__proto__']: { title: 'kept' },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      S: { select: null },
      St: { status: null },
      D: { date: null },
      E: { email: null },
      P: { phone_number: null },
      N: { number: null },
      M: { multi_select: [] },
      T: { rich_text: [] },
    });
    expect(Object.hasOwn(r.value, '__proto__')).toBe(true);
    expect(JSON.stringify(r.value)).toContain('"__proto__":{"title"');
  });

  it('REQ-473: text never splits a character in half, and each limit fails before the send', () => {
    const text = 'x'.repeat(1_999) + '😀' + 'y';
    const r = notionProperties({ T: { title: text } });
    expect(r.ok && r.value['T']).toEqual({
      title: [
        { type: 'text', text: { content: 'x'.repeat(1_999) } },
        { type: 'text', text: { content: '😀y' } },
      ],
    });
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${String(i)}`, { number: i }]));
    expect(notionProperties(many(100)).ok).toBe(true);
    expect(notionProperties(many(101))).toMatchObject({ ok: false });
    expect(
      notionProperties({
        M: { multi_select: Array.from({ length: 101 }, (_, i) => `t${String(i)}`) },
      }),
    ).toMatchObject({ ok: false });
    expect(notionProperties({ E: { email: `${'a'.repeat(200)}@x.io` } })).toMatchObject({
      ok: false,
    });
    expect(notionProperties({ S: { select: 'a,b' } })).toMatchObject({ ok: false });
    expect(notionProperties({ D: { date: 'tomorrow' } })).toMatchObject({ ok: false });
    expect(notionProperties({ D: { date: '2026-12-09T10:30:00+04:00' } }).ok).toBe(true);
    const big = Object.fromEntries(
      Array.from({ length: 3 }, (_, i) => [`t${String(i)}`, { rich_text: 'é'.repeat(100_000) }]),
    );
    expect(notionProperties(big)).toEqual({
      ok: false,
      message: 'properties is over 450000 bytes',
    });
  });

  it('REQ-473: a bad data source id or property value sends nothing', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [params({ N: { title: 'x' } }, { data_source_id: '{{trigger.body.bad}}' }), 'data_source_id'],
      [params({ N: { number: '{{trigger.body.text}}' } }), 'is not a number'],
      [params({ N: { checkbox: '{{trigger.body.text}}' } }), 'is not true or false'],
      [params({ N: { multi_select: '{{trigger.body.text}}' } }), 'is not a list of names'],
      [params({ N: { title: '{{trigger.body.obj}}' } }), 'is not text'],
      [params('{{trigger.body.list}}'), 'properties is not an object'],
    ];
    for (const [p, message] of cases) {
      const client = new FakeSideEffectClient();
      const result = await notionCreatePageExecutor({ client }).execute(
        opened(planned(p, { bad: '../users', text: 'abc', obj: { a: 1 }, list: [1] })),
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
  });

  it('REQ-473: only a 429 or 503 is retried; a timeout or another 5xx may have created the page, so it fails', async () => {
    const run = async (err: UpstreamError) =>
      notionCreatePageExecutor({ client: new FakeSideEffectClient().answer(err) }).execute(
        opened(planned(params({ N: { title: 'x' } }))),
        ctx,
      );
    const http = (status: number) =>
      new UpstreamError('upstream_http', 'transient', `HTTP ${String(status)}`, { status });
    expect(await run(http(429))).toMatchObject({ class: 'transient' });
    expect(await run(http(503))).toMatchObject({ class: 'transient' });
    expect(await run(http(500))).toMatchObject({ class: 'permanent' });
    expect(
      await run(new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out')),
    ).toMatchObject({ class: 'permanent' });
  });

  it('REQ-473: an answer without the page id and url is invalid, and without a credential nothing is sent', async () => {
    const odd = await notionCreatePageExecutor({
      client: new FakeSideEffectClient().answer({
        status: 200,
        body: { id: 'p' },
        replayed: false,
      }),
    }).execute(opened(planned(params({ N: { title: 'x' } }))), ctx);
    expect(odd).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    const client = new FakeSideEffectClient();
    const none = await notionCreatePageExecutor({ client }).execute(
      planned(params({ N: { title: 'x' } })),
      ctx,
    );
    expect(none).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(client.requests).toEqual([]);
  });
});

describe('notion_create_page publish checks', () => {
  const errors = (p: Record<string, unknown>, connections = true) => {
    const res = validateDefinition(definition(p), pack, { extension, connections });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };

  it('REQ-473: publish needs one auth reference, a Notion id and the property shorthand', () => {
    expect(errors(params({ Name: { title: '{{trigger.body.s}}' }, N: { number: 1 } }))).toEqual([]);
    expect(
      errors({ ...params({ N: { title: 'x' } }), auth: { authorization: 'Bearer x' } }),
    ).toEqual([
      expect.arrayContaining(['invalid_connection_ref', 'nodes.0.params.auth.authorization']),
    ]);
    expect(
      errors({
        ...params({ N: { title: 'x' } }),
        auth: { 'notion-version': { $connection: 'n' } },
      }),
    ).toEqual([
      [
        'invalid_connection_ref',
        'nodes.0.params.auth',
        'notion_create_page sends one credential, as auth.authorization from a bearer or OAuth2 connection holding a Notion integration token',
      ],
    ]);
    expect(
      errors(params({ N: { title: 'x' } }, { data_source_id: 'abc' })).map((e) => e[1]),
    ).toEqual(['nodes.0.params.data_source_id']);
    expect(errors(params({})).map((e) => e[1])).toEqual(['nodes.0.params.properties']);
    expect(errors(params({ N: 'plain' })).map((e) => e[1])).toEqual(['nodes.0.params.properties']);
    expect(errors(params({ N: { relation: ['x'] } })).map((e) => e[1])).toEqual([
      'nodes.0.params.properties',
    ]);
    expect(errors(params({ N: { title: 'a', number: 1 } })).map((e) => e[1])).toEqual([
      'nodes.0.params.properties',
    ]);
    expect(errors(params({ N: { title: { $connection: 'notion' } } })).length).toBeGreaterThan(0);
    expect(
      errors(params({ N: { title: 'x' } }, { data_source_id: '{{trigger.body.id}}' })),
    ).toEqual([]);
  });

  it('REQ-473: a run pins the connection and needs the notion_page_step feature', () => {
    const def = definition(params({ N: { title: 'x' } }));
    expect(definitionConnectionNames(def)).toEqual(['notion']);
    expect(requiredFeatures({ snapshot: def })).toContain('notion_page_step');
  });
});

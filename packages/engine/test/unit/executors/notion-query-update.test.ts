import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  notionFilter,
  notionMatch,
  notionQueryPagesExecutor,
  notionUpdatePageExecutor,
} from '../../../src/executors/notion-query-update.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const AUTH = { authorization: { $connection: 'notion_token' } };
const SOURCE = '248104cd-477e-80af-bc30-000bd28de8f9';
const PAGE = '59833787-2cf9-4fdf-8782-e53db20768a5';

function definition(
  params: Record<string, unknown>,
  type = 'notion_query_pages',
): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_notion',
    name: 'Notion',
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
  type = 'notion_query_pages',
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
  input: { ...step.input, auth: { authorization: 'Bearer ntn_test' } },
});

const text = (type: 'title' | 'rich_text', s: string) => ({
  type,
  [type]: s === '' ? [] : [{ type: 'text', plain_text: s, text: { content: s } }],
});
const pageOf = (id: string, properties: unknown, more: Record<string, unknown> = {}) => ({
  object: 'page',
  id,
  url: `https://www.notion.so/${id.replaceAll('-', '')}`,
  created_time: '2026-12-08T05:00:00.000Z',
  in_trash: false,
  properties,
  ...more,
});
const listed = (results: unknown[], hasMore = false) => ({
  status: 200,
  body: { object: 'list', results, has_more: hasMore, next_cursor: hasMore ? 'c1' : null },
  replayed: false,
});
const query = (match: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  data_source_id: SOURCE,
  match,
  ...more,
});
const update = (properties: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  page_id: PAGE,
  properties,
  ...more,
});
const ID = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;

describe('notion_query_pages step', () => {
  it('REQ-473: lists the pages whose properties equal the match, as a read with no step key', async () => {
    const step = planned(
      query(
        { Email: { email: '{{trigger.body.email}}' }, Score: { number: '{{trigger.body.score}}' } },
        { limit: 5 },
      ),
      { email: 'ada@example.com', score: 42 },
    );
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    const client = new FakeSideEffectClient().answer(
      listed([
        pageOf(PAGE, {
          Name: text('title', 'Ada'),
          Email: { type: 'email', email: 'ada@example.com' },
          Score: { type: 'number', number: 42 },
          Stage: { type: 'status', status: { name: 'Open' } },
          Tags: { type: 'multi_select', multi_select: [{ name: 'vip' }] },
          Due: { type: 'date', date: { start: '2026-12-09' } },
          Owner: { type: 'people', people: [] },
        }),
      ]),
    );
    const result = await notionQueryPagesExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: `https://api.notion.com/v1/data_sources/${SOURCE}/query`,
        headers: { authorization: 'Bearer ntn_test', 'notion-version': '2026-03-11' },
        body: {
          filter: {
            and: [
              { property: 'Email', email: { equals: 'ada@example.com' } },
              { property: 'Score', number: { equals: 42 } },
            ],
          },
          page_size: 100,
        },
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        count: 1,
        truncated: false,
        pages: [
          {
            id: PAGE,
            created_time: '2026-12-08T05:00:00.000Z',
            properties: {
              Name: 'Ada',
              Email: 'ada@example.com',
              Score: 42,
              Stage: 'Open',
              Tags: ['vip'],
              Due: '2026-12-09',
            },
          },
        ],
      },
    });
  });

  it('REQ-473: empty text filters on is_empty, and a page that is not an exact match is dropped', async () => {
    const m = notionMatch({ Notes: { rich_text: '' }, Done: { checkbox: false } });
    expect(m.ok && notionFilter(m.conditions)).toEqual({
      and: [
        { property: 'Notes', rich_text: { is_empty: true } },
        { property: 'Done', checkbox: { equals: false } },
      ],
    });
    const client = new FakeSideEffectClient().answer(
      listed([
        pageOf(ID('a'), { Name: text('title', 'ada') }),
        pageOf(ID('b'), { Name: text('rich_text', 'Ada') }),
        pageOf(ID('c'), { Name: text('title', 'Ada') }, { in_trash: true }),
        { object: 'data_source', id: ID('d'), properties: { Name: text('title', 'Ada') } },
        pageOf(ID('e'), { Name: text('title', 'Ada') }),
      ]),
    );
    const result = await notionQueryPagesExecutor({ client }).execute(
      opened(planned(query({ Name: { title: 'Ada' } }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, pages: [{ id: ID('e') }] },
    });
  });

  it('REQ-473: near misses never use up the limit, and truncated says when Notion has more', async () => {
    const near = ['a', 'b', 'c'].map((c) =>
      pageOf(ID(c), { Stage: { type: 'select', select: { name: 'open' } } }),
    );
    const client = new FakeSideEffectClient().answer(
      listed(
        [...near, pageOf(PAGE, { Stage: { type: 'select', select: { name: 'Open' } } })],
        true,
      ),
    );
    const result = await notionQueryPagesExecutor({ client }).execute(
      opened(planned(query({ Stage: { select: 'Open' } }, { limit: 1 }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, truncated: true, pages: [{ id: PAGE }] },
    });
  });

  it('REQ-473: a bad match or limit sends nothing, and a failed read is retried like any read', async () => {
    for (const [p, message] of [
      [query({ A: 'a' }), 'one type and its value'],
      [query({ A: { people: 'x' } }), "type this step can't match"],
      [query({ A: { number: '{{trigger.body.word}}' } }), 'is not a number'],
      [query({ A: { checkbox: 'yes' } }), 'is not true or false'],
      [query({ A: { title: '{{trigger.body.obj}}' } }), 'is not text'],
      [query({ A: { title: 'a' } }, { limit: 101 }), 'limit is not'],
      [
        query({ A: { title: 'a' } }, { data_source_id: '{{trigger.body.word}}' }),
        'not a Notion id',
      ],
      [query({}), 'match is empty'],
      [query('Name'), 'match is not an object'],
      [
        query(
          Object.fromEntries(
            Array.from({ length: 11 }, (_, i) => [`P${String(i)}`, { title: 'a' }]),
          ),
        ),
        'more than 10',
      ],
      [query({ ' ': { title: 'a' } }), 'not a property name'],
      [query({ A: { title: 'x'.repeat(2001) } }), 'over 2000'],
      [query({ A: { title: 'a' } }, { data_source_id: '{{trigger.body.obj}}' }), 'not a Notion id'],
      [query({ A: { email: '{{trigger.body.none}}' } }), 'use "" to match an empty property'],
    ] as const) {
      const client = new FakeSideEffectClient();
      const result = await notionQueryPagesExecutor({ client }).execute(
        opened(planned(p, { word: 'x/../y', obj: { a: 1 }, none: null })),
        ctx,
      );
      expect(result, message).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    const timeout = await notionQueryPagesExecutor({
      client: new FakeSideEffectClient().answer(
        new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out'),
      ),
    }).execute(opened(planned(query({ A: { title: 'a' } }))), ctx);
    expect(timeout).toMatchObject({ class: 'transient' });
  });

  it('REQ-473: numbers and checkboxes match exactly, and the limit cuts exact matches', async () => {
    const client = new FakeSideEffectClient().answer(
      listed([
        pageOf(ID('a'), {
          Score: { type: 'number', number: 3.5 },
          Done: { type: 'checkbox', checkbox: true },
        }),
        pageOf(ID('b'), {
          Score: { type: 'number', number: 3 },
          Done: { type: 'checkbox', checkbox: false },
        }),
        pageOf(ID('c'), {
          Score: { type: 'number', number: 3 },
          Done: { type: 'checkbox', checkbox: true },
        }),
        pageOf(ID('e'), {
          Score: { type: 'number', number: 3 },
          Done: { type: 'checkbox', checkbox: true },
        }),
      ]),
    );
    const result = await notionQueryPagesExecutor({ client }).execute(
      opened(planned(query({ Score: { number: 3 }, Done: { checkbox: true } }, { limit: 1 }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, truncated: false, pages: [{ id: ID('c') }] },
    });
  });

  it('REQ-473: an answer without results fails the query loudly', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { object: 'list' },
      replayed: false,
    });
    const result = await notionQueryPagesExecutor({ client }).execute(
      opened(planned(query({ A: { title: 'a' } }))),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      error: { code: 'upstream_invalid_response' },
    });
  });

  it('REQ-473: a property named __proto__ stays a plain property in the output', async () => {
    const properties: unknown = JSON.parse(
      '{"__proto__": {"type": "rich_text", "rich_text": [{"plain_text": "x"}]}, "Name": {"type": "title", "title": [{"plain_text": "A"}]}}',
    );
    const client = new FakeSideEffectClient().answer(listed([pageOf(PAGE, properties)]));
    const result = await notionQueryPagesExecutor({ client }).execute(
      opened(planned(query({ Name: { title: 'A' } }))),
      ctx,
    );
    const field = (from: unknown, key: string | number): unknown =>
      typeof from === 'object' && from !== null ? Reflect.get(from, key) : undefined;
    const out = field(field(field(result, 'output'), 'pages'), 0);
    const props = field(out, 'properties');
    expect(typeof props === 'object' && props !== null && Object.hasOwn(props, '__proto__')).toBe(
      true,
    );
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
  });
});

describe('notion_query_pages answers', () => {
  const run = (answer: unknown, match: unknown = { Name: { title: 'A' } }) =>
    notionQueryPagesExecutor({
      client: new FakeSideEffectClient().answer({ status: 200, body: answer, replayed: false }),
    }).execute(opened(planned(query(match))), ctx);

  it('REQ-473: a step without an opened credential or with a non-object answer sends or reads nothing', async () => {
    const client = new FakeSideEffectClient();
    expect(
      await notionQueryPagesExecutor({ client }).execute(
        planned(query({ A: { title: 'a' } })),
        ctx,
      ),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(client.requests).toEqual([]);
    expect(await run('oops')).toMatchObject({
      kind: 'failed',
      error: { code: 'upstream_invalid_response' },
    });
  });

  it('REQ-473: malformed pages are skipped, and odd property values read as empty, never as a match', async () => {
    const result = await run(
      {
        results: [
          'not a page',
          { object: 'page', properties: { Name: text('title', 'A') } },
          { object: 'page', id: ID('a'), properties: 'none' },
          pageOf(ID('b'), {}),
          pageOf(ID('c'), {
            Name: { type: 'title', title: 'A' },
            Site: { type: 'url', url: null },
          }),
          pageOf(ID('d'), {
            Name: { type: 'title', title: [{ text: 'A' }] },
            Site: { type: 'url', url: null },
          }),
          {
            object: 'page',
            id: ID('e'),
            properties: {
              Name: text('title', 'A'),
              Site: { type: 'url', url: null },
              Odd: 'x',
              Untyped: { title: [] },
              Score: { type: 'number', number: null },
              Done: { type: 'checkbox' },
              Stage: { type: 'select', select: null },
              Tags: { type: 'multi_select', multi_select: [{ name: 'a' }, { id: 'x' }] },
              Bad: { type: 'multi_select', multi_select: 'a' },
              Due: { type: 'date', date: null },
              Made: { type: 'created_time', created_time: '2026-12-01T00:00:00.000Z' },
              Owner: { type: 'people', people: [] },
            },
          },
        ],
        has_more: false,
      },
      { Name: { title: 'A' }, Site: { url: '' } },
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        count: 1,
        pages: [
          {
            id: ID('e'),
            url: '',
            created_time: '',
            properties: {
              Name: 'A',
              Site: null,
              Score: null,
              Stage: null,
              Tags: ['a'],
              Due: null,
              Made: '2026-12-01T00:00:00.000Z',
            },
          },
        ],
      },
    });
    const props = result.kind === 'succeeded' ? JSON.stringify(result.output) : '';
    for (const left of ['Odd', 'Untyped', 'Done', 'Bad', 'Owner'])
      expect(props).not.toContain(left);
  });
});

describe('notion_update_page step', () => {
  it('REQ-473: sets properties on one page with PATCH, as a side effect with the step key', async () => {
    const step = planned(
      update({ Stage: { status: '{{trigger.body.stage}}' }, Score: { number: 7 } }),
      { stage: 'Done' },
      'notion_update_page',
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { object: 'page', id: PAGE, url: 'https://www.notion.so/p' },
      replayed: false,
    });
    const result = await notionUpdatePageExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'PATCH',
        url: `https://api.notion.com/v1/pages/${PAGE}`,
        headers: { authorization: 'Bearer ntn_test', 'notion-version': '2026-03-11' },
        body: { properties: { Stage: { status: { name: 'Done' } }, Score: { number: 7 } } },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { page_id: PAGE, url: 'https://www.notion.so/p' },
    });
  });

  it('REQ-473: setting the same values again is harmless, so a timeout or 5xx is retried', async () => {
    const run = async (err: UpstreamError) =>
      notionUpdatePageExecutor({ client: new FakeSideEffectClient().answer(err) }).execute(
        opened(planned(update({ A: { number: 1 } }), {}, 'notion_update_page')),
        ctx,
      );
    expect(
      await run(new UpstreamError('upstream_timeout', 'transient', 'timed out')),
    ).toMatchObject({ class: 'transient' });
    expect(
      await run(new UpstreamError('upstream_http', 'transient', 'HTTP 502', { status: 502 })),
    ).toMatchObject({ class: 'transient' });
    // Notion's 409 is an edit collision it asks to retry.
    expect(
      await run(new UpstreamError('upstream_http', 'permanent', 'HTTP 409', { status: 409 })),
    ).toMatchObject({ class: 'transient' });
    expect(
      await run(new UpstreamError('upstream_http', 'permanent', 'HTTP 400', { status: 400 })),
    ).toMatchObject({ class: 'permanent' });
    const bare = await notionUpdatePageExecutor({
      client: new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false }),
    }).execute(opened(planned(update({ A: { number: 1 } }), {}, 'notion_update_page')), ctx);
    expect(bare).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
  });

  it('REQ-473: no credential, a non-object answer or a step without its key are handled', async () => {
    const client = new FakeSideEffectClient();
    expect(
      await notionUpdatePageExecutor({ client }).execute(
        planned(update({ A: { number: 1 } }), {}, 'notion_update_page'),
        ctx,
      ),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(client.requests).toEqual([]);
    const odd = await notionUpdatePageExecutor({
      client: new FakeSideEffectClient().answer({ status: 200, body: 'x', replayed: false }),
    }).execute(opened(planned(update({ A: { number: 1 } }), {}, 'notion_update_page')), ctx);
    expect(odd).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    // A step planned without a key (never for a side effect today) sends none rather than "null".
    const keyless = new FakeSideEffectClient().answer({
      status: 200,
      body: { id: PAGE, url: 'u' },
      replayed: false,
    });
    const step = opened(planned(update({ A: { number: 1 } }), {}, 'notion_update_page'));
    await notionUpdatePageExecutor({ client: keyless }).execute(
      { ...step, idempotencyKey: null },
      ctx,
    );
    expect(keyless.requests[0]?.idempotencyKey).toBeUndefined();
  });

  it('REQ-473: a bad page id or property sends nothing', async () => {
    for (const p of [
      update({ A: { number: 1 } }, { page_id: '{{trigger.body.id}}' }),
      update({ A: { number: 1 } }, { page_id: '{{trigger.body.obj}}' }),
      update({ A: { number: 'x' } }),
      update({ A: { relation: [] } }),
    ]) {
      const client = new FakeSideEffectClient();
      const result = await notionUpdatePageExecutor({ client }).execute(
        opened(planned(p, { id: '../x', obj: { a: 1 } }, 'notion_update_page')),
        ctx,
      );
      expect(result).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(client.requests).toEqual([]);
    }
  });
});

describe('notion query and update publish checks', () => {
  const errors = (p: Record<string, unknown>, type: string) => {
    const res = validateDefinition(definition(p, type), pack, { extension, connections: true });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };
  const paths = (p: Record<string, unknown>, type: string) => errors(p, type).map((e) => e[1]);

  it('REQ-473: publish checks the match, the limit, the ids, the properties and the credential', () => {
    expect(
      errors(
        query({ Email: { email: '{{trigger.body.e}}' }, Done: { checkbox: true } }, { limit: 20 }),
        'notion_query_pages',
      ),
    ).toEqual([]);
    expect(paths(query({ A: { people: 'x' } }), 'notion_query_pages')).toEqual([
      'nodes.0.params.match',
    ]);
    expect(paths(query({ A: { title: 'a' } }, { limit: 0 }), 'notion_query_pages')).toEqual([
      'nodes.0.params.limit',
    ]);
    expect(
      paths(query({ A: { title: 'a' } }, { data_source_id: 'x' }), 'notion_query_pages'),
    ).toEqual(['nodes.0.params.data_source_id']);
    expect(errors(update({ A: { number: 1 } }), 'notion_update_page')).toEqual([]);
    expect(paths(update({ A: { number: 1 } }, { page_id: 'x' }), 'notion_update_page')).toEqual([
      'nodes.0.params.page_id',
    ]);
    expect(paths(update({ A: 'x' }), 'notion_update_page')).toEqual(['nodes.0.params.properties']);
    expect(
      paths(
        { ...update({ A: { number: 1 } }), auth: { authorization: 'Bearer x' } },
        'notion_update_page',
      ),
    ).toEqual(['nodes.0.params.auth.authorization']);
  });

  it('REQ-473: a run pins the connection and needs the notion_query_update_steps feature', () => {
    for (const [p, type] of [
      [query({ A: { title: 'a' } }), 'notion_query_pages'],
      [update({ A: { number: 1 } }), 'notion_update_page'],
    ] as const) {
      const def = definition(p, type);
      expect(definitionConnectionNames(def)).toEqual(['notion_token']);
      expect(requiredFeatures({ snapshot: def })).toContain('notion_query_update_steps');
    }
  });
});

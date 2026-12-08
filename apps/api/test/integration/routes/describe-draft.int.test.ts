import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BuilderDraftResponse,
  CompileRefusalResponse,
  DescribedDraftResponse,
  ErrorBody,
  REDACTED,
  Workflow,
} from '@relay/contract';
import {
  loadCatalog,
  UpstreamError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import { compile } from '@relay/nl-compiler';
import { recordedLabelOf } from '../../../src/compiler-provider.js';
import { labelledCompile } from '../../../src/services/compile-binding.js';
import type { CompileFn } from '../../../src/services/compile-service.js';
import { AUTH, catalogJson, startApi, type ApiHarness } from '../../support/api-harness.js';

// POST /workflows/{id}/builder/draft/compile (REQ-562) through the real route, services and
// compiler library, with a scripted model: the description lands in the builder draft only.

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const SECRET = 'whsec_describe_1';
const catalog = loadCatalog(catalogJson);

let answer: (req: AiRequest) => string | Promise<string> = () => '';
let modelCalls = 0;
const ai: AiProvider = {
  async complete(request: AiRequest): Promise<AiResponse> {
    modelCalls += 1;
    return {
      text: await answer(request),
      usage: { prompt: 1, completion: 1 },
      model: request.model,
      finishReason: 'stop',
    };
  },
};
const RECORDED = 'Recorded on openai/gpt-6-luna, 2026-12-01';
const replay: AiProvider = {
  async complete(request, signal) {
    return { ...(await ai.complete(request, signal)), meta: { 'x-relay-recorded': RECORDED } };
  },
};
const boundTo =
  (model: AiProvider, questions = false): CompileFn =>
  (description, identity) =>
    compile(description, {
      ai: model,
      catalog,
      model: 'test-model',
      maxTokens: 2048,
      timeoutMs: 5_000,
      identity,
      questions,
    });
const bound = boundTo(ai);

const COMPILED_WORKFLOW = {
  trigger: { type: 'webhook' },
  entry: 'tell',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'tell',
      type: 'notify',
      params: { channel: 'chat', to: '#support', message: 'Order {{trigger.body.id}}' },
      next: null,
    },
  ],
};
const COMPILED = JSON.stringify({
  kind: 'workflow',
  explanation: 'Tell support about each order.',
  workflow: COMPILED_WORKFLOW,
});
const REFUSAL = JSON.stringify({
  kind: 'refusal',
  reason: 'No CRM node.',
  missing_capabilities: ['salesforce update'],
});

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
let rec: ApiHarness;
let asking: ApiHarness;
beforeAll(async () => {
  [on, off, graded, rec, asking] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' }, compile: bound }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi({ compile: bound }),
    startApi({
      env: { RELAY_PROFILE: 'production' },
      compile: (d, id) => labelledCompile(replay, recordedLabelOf, (seen) => boundTo(seen)(d, id)),
    }),
    startApi({ env: { RELAY_PROFILE: 'production' }, compile: boundTo(ai, true) }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close(), rec.close(), asking.close()]);
});

const call = (
  h: ApiHarness,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  opts: { payload?: unknown; ifMatch?: string; secret?: string } = {},
) =>
  h.app.inject({
    method,
    url,
    headers: {
      ...(opts.payload === undefined ? AUTH : JSON_HEADERS),
      ...(opts.ifMatch === undefined ? {} : { 'if-match': opts.ifMatch }),
    },
    ...(opts.payload === undefined ? {} : { payload: JSON.stringify(opts.payload) }),
  });
const describeInto = (h: ApiHarness, id: string, ifMatch: string, description = 'Tell support.') =>
  call(h, 'POST', `/workflows/${id}/builder/draft/compile`, {
    payload: { description },
    ifMatch,
  });
const readDraft = async (h: ApiHarness, id: string) =>
  BuilderDraftResponse.parse(
    JSON.parse((await call(h, 'GET', `/workflows/${id}/builder/draft`)).body),
  );
const readWorkflow = async (h: ApiHarness, id: string) =>
  Workflow.parse(JSON.parse((await call(h, 'GET', `/workflows/${id}`)).body));
const versionsOf = async (h: ApiHarness, id: string): Promise<unknown> =>
  JSON.parse((await call(h, 'GET', `/workflows/${id}/versions`)).body);
const runCount = async (h: ApiHarness, id: string) =>
  (
    await h.db
      .selectFrom('runs')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('workflow_id', '=', id)
      .executeTakeFirstOrThrow()
  ).n;
const storedDraft = async (h: ApiHarness, id: string): Promise<string> =>
  JSON.stringify(
    (
      await h.db
        .selectFrom('workflow_builder_drafts')
        .select('definition')
        .where('workflow_id', '=', id)
        .executeTakeFirstOrThrow()
    ).definition,
  );
const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;
const fire = (h: ApiHarness, id: string, secret = SECRET) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': secret },
    payload: '{}',
  });

function def(id: string, trigger: Record<string, unknown> = { type: 'webhook', secret: SECRET }) {
  return {
    id,
    name: `Describe ${id}`,
    trigger,
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  };
}

async function published(h: ApiHarness, id: string, trigger?: Record<string, unknown>) {
  expect((await call(h, 'POST', '/workflows', { payload: def(id, trigger) })).statusCode).toBe(201);
  expect((await call(h, 'POST', `/workflows/${id}/publish`, { payload: {} })).statusCode).toBe(200);
}

describe('describe into a builder draft (REQ-562)', () => {
  it('REQ-562: the compiled draft lands in the builder draft only; the published workflow keeps serving', async () => {
    await published(on, 'wf_desc_pin');
    const before = await readWorkflow(on, 'wf_desc_pin');
    const versionsBefore = await versionsOf(on, 'wf_desc_pin');
    answer = () => COMPILED;

    const res = await describeInto(on, 'wf_desc_pin', '0');
    expect(res.statusCode).toBe(200);
    const body = DescribedDraftResponse.parse(res.json());
    expect(body.explanation).toBe('Tell support about each order.');
    expect(body.draft).toMatchObject({
      revision: 1,
      stale: false,
      definition: {
        id: 'wf_desc_pin',
        name: 'Describe wf_desc_pin',
        trigger: { type: 'webhook', secret: REDACTED },
        entry: 'tell',
      },
      ui: { schema: 1, nodes: {}, notes: [], groups: [] },
    });
    expect(body.commit_unpublishes).toBe(true);

    expect(await readWorkflow(on, 'wf_desc_pin')).toEqual(before);
    expect(await versionsOf(on, 'wf_desc_pin')).toEqual(versionsBefore);
    expect(await runCount(on, 'wf_desc_pin')).toBe('0');
    expect((await fire(on, 'wf_desc_pin')).statusCode).toBe(202);
  });

  it('REQ-562: committing a described draft keeps the stored webhook secret', async () => {
    await published(on, 'wf_desc_keep');
    answer = () => COMPILED;
    expect((await describeInto(on, 'wf_desc_keep', '0')).statusCode).toBe(200);

    const committed = await call(on, 'POST', '/workflows/wf_desc_keep/builder/draft/commit', {
      payload: {},
      ifMatch: '1',
    });
    expect(committed.statusCode).toBe(200);
    expect(
      (await call(on, 'POST', '/workflows/wf_desc_keep/publish', { payload: {} })).statusCode,
    ).toBe(200);
    expect((await readWorkflow(on, 'wf_desc_keep')).definition.entry).toBe('tell');
    expect((await fire(on, 'wf_desc_keep')).statusCode).toBe(202);
  });

  it('REQ-562: a workflow with no webhook secret gets a fresh one the model never chose, and commits', async () => {
    await published(on, 'wf_desc_manual', { type: 'manual' });
    answer = () => COMPILED;
    expect((await describeInto(on, 'wf_desc_manual', '0')).statusCode).toBe(200);
    const stored = await on.db
      .selectFrom('workflow_builder_drafts')
      .select('definition')
      .where('workflow_id', '=', 'wf_desc_manual')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.definition)).toMatch(/"secret":"whsec_[A-Za-z0-9_-]{32}"/);
    const committed = await call(on, 'POST', '/workflows/wf_desc_manual/builder/draft/commit', {
      payload: {},
      ifMatch: '1',
    });
    expect(committed.statusCode).toBe(200);
  });

  it('REQ-562: a draft already open is replaced only at its current revision', async () => {
    await published(on, 'wf_desc_rev');
    answer = () => COMPILED;
    expect((await describeInto(on, 'wf_desc_rev', '0')).statusCode).toBe(200);
    const stale = await describeInto(on, 'wf_desc_rev', '0');
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('revision_conflict');
    expect((await describeInto(on, 'wf_desc_rev', '1')).statusCode).toBe(200);
    expect((await readDraft(on, 'wf_desc_rev')).draft?.revision).toBe(2);
  });

  it('REQ-562: a refusal answers 200 and writes no draft, leaving an open one as it was', async () => {
    await published(on, 'wf_desc_refuse');
    answer = () => REFUSAL;
    const res = await describeInto(on, 'wf_desc_refuse', '0');
    expect(res.statusCode).toBe(200);
    expect(CompileRefusalResponse.parse(res.json()).refusal.missing_capabilities).toEqual([
      'salesforce update',
    ]);
    expect((await readDraft(on, 'wf_desc_refuse')).draft).toBeNull();

    answer = () => COMPILED;
    expect((await describeInto(on, 'wf_desc_refuse', '0')).statusCode).toBe(200);
    const open = await readDraft(on, 'wf_desc_refuse');
    answer = () => REFUSAL;
    expect((await describeInto(on, 'wf_desc_refuse', '1')).statusCode).toBe(200);
    expect(await readDraft(on, 'wf_desc_refuse')).toEqual(open);
  });

  it('REQ-562: an answer still broken after the repairs is 422 compile_failed, with no draft', async () => {
    await published(on, 'wf_desc_broken');
    answer = () => '{"kind":"workflow"}';
    const broken = await describeInto(on, 'wf_desc_broken', '0');
    expect(broken.statusCode).toBe(422);
    expect(errorCode(broken.body)).toBe('compile_failed');
    expect((await readDraft(on, 'wf_desc_broken')).draft).toBeNull();
  });

  it('REQ-562: a failed model call is 502 compile_upstream_failed, with no draft', async () => {
    await published(on, 'wf_desc_fail');
    answer = () => {
      throw new UpstreamError('upstream_timeout', 'transient', 'model call timed out');
    };
    const down = await describeInto(on, 'wf_desc_fail', '0');
    expect(down.statusCode).toBe(502);
    expect(errorCode(down.body)).toBe('compile_upstream_failed');
    expect((await readDraft(on, 'wf_desc_fail')).draft).toBeNull();
  });

  it('REQ-562: an unknown workflow is 404 not_found and the model is never called', async () => {
    let called = false;
    answer = () => {
      called = true;
      return COMPILED;
    };
    const res = await describeInto(on, 'wf_desc_missing', '0');
    expect(res.statusCode).toBe(404);
    expect(errorCode(res.body)).toBe('not_found');
    expect(called).toBe(false);
  });

  it('REQ-562: off unless NL_COMPILER_ENABLED, and absent from the graded profile', async () => {
    await published(off, 'wf_desc_off');
    const res = await describeInto(off, 'wf_desc_off', '0');
    expect(res.statusCode).toBe(404);
    expect(errorCode(res.body)).toBe('feature_disabled');
    await published(graded, 'wf_desc_graded');
    const absent = await describeInto(graded, 'wf_desc_graded', '0');
    expect(absent.statusCode).toBe(404);
    expect(absent.body).not.toContain('feature_disabled');
  });

  it('REQ-562: the id, name and secret come from the server, never from the model', async () => {
    await published(on, 'wf_desc_evil');
    answer = () =>
      JSON.stringify({
        kind: 'workflow',
        explanation: 'x',
        id: 'wf_evil',
        name: 'Evil',
        workflow: {
          ...COMPILED_WORKFLOW,
          id: 'wf_evil',
          name: 'Evil',
          trigger: { type: 'webhook', secret: 'whsec_from_the_model_123' },
        },
      });
    expect((await describeInto(on, 'wf_desc_evil', '0')).statusCode).toBe(200);
    const stored = await storedDraft(on, 'wf_desc_evil');
    expect(stored).not.toContain('wf_evil');
    expect(stored).not.toContain('Evil');
    expect(stored).not.toContain('whsec_from_the_model_123');
    expect(stored).toContain('"name":"Describe wf_desc_evil"');
    expect(stored).toContain(`"secret":"${REDACTED}"`);
  });

  it('REQ-562: a stale revision is refused before the model is called', async () => {
    await published(on, 'wf_desc_early');
    answer = () => COMPILED;
    expect((await describeInto(on, 'wf_desc_early', '0')).statusCode).toBe(200);
    const calls = modelCalls;
    const stale = await describeInto(on, 'wf_desc_early', '0');
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('revision_conflict');
    expect(modelCalls).toBe(calls);
  });

  it('REQ-562: a workflow changed during the model call is 409 workflow_changed, with no draft', async () => {
    await published(on, 'wf_desc_race');
    answer = async () => {
      const renamed = { ...def('wf_desc_race'), name: 'Renamed meanwhile' };
      const put = await call(on, 'PUT', '/workflows/wf_desc_race', { payload: renamed });
      expect(put.statusCode).toBe(200);
      return COMPILED;
    };
    const res = await describeInto(on, 'wf_desc_race', '0');
    expect(res.statusCode).toBe(409);
    expect(errorCode(res.body)).toBe('workflow_changed');
    expect((await readDraft(on, 'wf_desc_race')).draft).toBeNull();
  });

  it('REQ-562: a replayed answer says when and on which model it was recorded', async () => {
    await published(rec, 'wf_desc_rec');
    answer = () => COMPILED;
    const res = await describeInto(rec, 'wf_desc_rec', '0');
    expect(DescribedDraftResponse.parse(res.json()).recorded).toBe(RECORDED);
  });

  it('REQ-328: with questions on the described draft carries them; off, or with none, it has no questions field', async () => {
    const withQuestions = JSON.stringify({
      ...JSON.parse(COMPILED),
      questions: ['Which channel should hear about orders?'],
    });
    await published(asking, 'wf_desc_ask');
    answer = () => withQuestions;
    const res = await describeInto(asking, 'wf_desc_ask', '0');
    expect(res.statusCode, res.body).toBe(200);
    expect(DescribedDraftResponse.parse(res.json()).questions).toEqual([
      'Which channel should hear about orders?',
    ]);
    await published(on, 'wf_desc_noask');
    const unasked = await describeInto(on, 'wf_desc_noask', '0');
    expect(unasked.statusCode).toBe(200);
    expect(unasked.json()).not.toHaveProperty('questions');
    await published(asking, 'wf_desc_none');
    answer = () => JSON.stringify({ ...JSON.parse(COMPILED), questions: [] });
    expect((await describeInto(asking, 'wf_desc_none', '0')).json()).not.toHaveProperty(
      'questions',
    );
  });

  it('REQ-562: the longest description the contract takes fits the body limit, even fully escaped', async () => {
    await published(on, 'wf_desc_long');
    answer = () => COMPILED;
    // A control character is escaped as six bytes in JSON, the most any character takes.
    const res = await describeInto(on, 'wf_desc_long', '0', `Tell${'\u0001'.repeat(3_989)}support`);
    expect(res.statusCode).toBe(200);
  });

  it("REQ-562: the draft carries the workflow's layout, so commit keeps its labels and notes", async () => {
    await published(on, 'wf_desc_layout');
    const layout = {
      schema: 1,
      nodes: { say: { x: 5, y: 6, label: 'Tell the team' } },
      notes: [{ id: 'n1', x: 1, y: 2, w: 100, h: 40, text: 'Owned by support' }],
      groups: [],
    };
    const put = await on.app.inject({
      method: 'PUT',
      url: '/workflows/wf_desc_layout/builder/ui',
      headers: { ...JSON_HEADERS, 'if-match': '0' },
      payload: JSON.stringify({ ui: layout }),
    });
    expect(put.statusCode).toBe(200);
    answer = () => COMPILED;
    const res = await describeInto(on, 'wf_desc_layout', '0');
    // The draft drops positions of steps it no longer has but keeps the free note.
    expect(DescribedDraftResponse.parse(res.json()).draft?.ui.notes).toEqual(layout.notes);
    const stored = await on.db
      .selectFrom('workflow_builder_drafts')
      .select('ui')
      .where('workflow_id', '=', 'wf_desc_layout')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.ui)).toContain('Owned by support');
  });
});

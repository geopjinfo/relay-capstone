import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompileDraftResponse, CompileRefusalResponse, ErrorBody, Workflow } from '@relay/contract';
import {
  loadCatalog,
  UpstreamError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import { compile, MAX_REPAIRS } from '@relay/nl-compiler';
import { recordedLabelOf } from '../../../src/compiler-provider.js';
import { labelledCompile } from '../../../src/services/compile-binding.js';
import type { CompileFn } from '../../../src/services/compile-service.js';
import { AUTH, catalogJson, startApi, type ApiHarness } from '../../support/api-harness.js';

// POST /workflows/compile through the real route, controller, service and compiler library, with
// a scripted model (REQ-101, REQ-105, REQ-106, REQ-107).

class ScriptedAi implements AiProvider {
  calls = 0;
  constructor(private readonly next: (call: number, req: AiRequest) => string) {}
  complete(request: AiRequest): Promise<AiResponse> {
    this.calls += 1;
    const text = this.next(this.calls, request);
    return Promise.resolve({
      text,
      usage: { prompt: 1, completion: 1 },
      model: request.model,
      finishReason: 'stop',
    });
  }
}

const catalog = loadCatalog(catalogJson);
const bound =
  (ai: AiProvider, questions = false): CompileFn =>
  (description, identity) =>
    compile(description, {
      ai,
      catalog,
      model: 'test-model',
      maxTokens: 2048,
      timeoutMs: 5_000,
      identity,
      questions,
    });

const SECRET_IN_DESCRIPTION = 'whsec_from_the_description_42';
const GATED_REFUND = {
  trigger: { type: 'webhook', secret: SECRET_IN_DESCRIPTION },
  entry: 'gate',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'gate',
      type: 'approval',
      params: { message: 'Refund {{trigger.body.order_id}}?' },
      next: 'refund',
    },
    {
      id: 'refund',
      type: 'order_action',
      params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
      next: null,
    },
  ],
};
const UNGATED = {
  ...GATED_REFUND,
  trigger: { type: 'webhook' },
  entry: 'refund',
  nodes: [GATED_REFUND.nodes[1]],
};
const asWorkflow = (w: unknown) =>
  JSON.stringify({
    kind: 'workflow',
    explanation: 'Gated refund.',
    workflow: w,
    id: 'wf_support_triage',
  });
const REFUSAL = JSON.stringify({
  kind: 'refusal',
  reason: 'No CRM node.',
  missing_capabilities: ['salesforce update'],
});

// One api with the compiler on; the model's answer is picked per test through `answer`.
let answer: (call: number, req: AiRequest) => string = () => REFUSAL;
const ai = new ScriptedAi((call, req) => answer(call, req));
// A replaying model: the same answers, labelled the way the recorded provider labels them (REQ-551).
const RECORDED = 'Recorded on openai/gpt-6-luna, 2026-12-01';
const replay: AiProvider = {
  async complete(request, signal) {
    const res = await ai.complete(request);
    signal.throwIfAborted();
    return { ...res, meta: { 'x-relay-recorded': RECORDED } };
  },
};
let on: ApiHarness;
let off: ApiHarness;
let rec: ApiHarness;
let asking: ApiHarness;
beforeAll(async () => {
  [on, off, rec, asking] = await Promise.all([
    startApi({ compile: bound(ai) }),
    startApi(),
    startApi({
      compile: (d, id) => labelledCompile(replay, recordedLabelOf, (seen) => bound(seen)(d, id)),
    }),
    startApi({ compile: bound(ai, true) }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), rec.close(), asking.close()]);
});

const post = (h: ApiHarness, payload: unknown, headers: Record<string, string> = AUTH) =>
  h.app.inject({
    method: 'POST',
    url: '/workflows/compile',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });
const workflowCount = async (h: ApiHarness) =>
  (
    await h.db
      .selectFrom('workflows')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
  ).n;

describe('compile route off by default (REQ-107)', () => {
  it('REQ-107: with NL_COMPILER_ENABLED unset the route answers 404 feature_disabled', async () => {
    const res = await post(off, { description: 'Email the customer when an order arrives.' });
    expect(res.statusCode).toBe(404);
    expect(ErrorBody.parse(res.json()).error.code).toBe('feature_disabled');
  });

  it('REQ-107: the route still needs the Bearer token, on or off', async () => {
    for (const h of [on, off]) {
      const res = await post(h, { description: 'x' }, {});
      expect(res.statusCode).toBe(401);
    }
  });
});

describe('compile route on (REQ-101, REQ-105, REQ-106)', () => {
  it('REQ-106: a valid answer is stored as a draft through the normal create path, 201', async () => {
    const description = `Refund an order after a manager approves. Our secret is ${SECRET_IN_DESCRIPTION}.`;
    // The model copies the secret from the description; the referee sends it back, then it complies.
    answer = (call) =>
      call % 2 === 1
        ? asWorkflow(GATED_REFUND)
        : asWorkflow({ ...GATED_REFUND, trigger: { type: 'webhook' } });
    ai.calls = 0;
    const res = await post(on, { description });
    expect(res.statusCode, res.body).toBe(201);
    const body = CompileDraftResponse.parse(res.json());
    expect(ai.calls).toBe(2);
    expect(body.draft.status).toBe('draft');
    expect(body.draft.id).toMatch(/^wf_nl_[0-9a-f]{12}$/);
    expect(body.draft.id).not.toBe('wf_support_triage');
    expect(body.explanation).toBe('Gated refund.');
    // REQ-105: the stored secret is the server's, never the one in the description.
    const row = await on.db
      .selectFrom('workflows')
      .select(['definition'])
      .where('id', '=', body.draft.id)
      .executeTakeFirstOrThrow();
    const stored = JSON.stringify(row.definition);
    expect(stored).not.toContain(SECRET_IN_DESCRIPTION);
    expect(stored).toMatch(/"secret":"whsec_[A-Za-z0-9_-]{32}"/);
    // Still a draft: it can't run until published, and publish accepts it.
    const read = await on.app.inject({
      method: 'GET',
      url: `/workflows/${body.draft.id}`,
      headers: AUTH,
    });
    expect(Workflow.parse(read.json()).status).toBe('draft');
    const pub = await on.app.inject({
      method: 'POST',
      url: `/workflows/${body.draft.id}/publish`,
      headers: AUTH,
    });
    expect(pub.statusCode, pub.body).toBe(200);
  });

  it('REQ-106: a refusal answers 200 and creates nothing', async () => {
    answer = () => REFUSAL;
    const before = await workflowCount(on);
    const res = await post(on, { description: 'Sync our Postgres table to Salesforce.' });
    expect(res.statusCode).toBe(200);
    expect(CompileRefusalResponse.parse(res.json())).toEqual({
      refusal: { reason: 'No CRM node.', missing_capabilities: ['salesforce update'] },
    });
    expect(await workflowCount(on)).toBe(before);
  });

  it(`REQ-106: an answer still broken after ${String(MAX_REPAIRS)} repairs is a 422 compile_failed with the last errors`, async () => {
    answer = () => asWorkflow(UNGATED);
    ai.calls = 0;
    const before = await workflowCount(on);
    const res = await post(on, { description: 'Refund every order with no human involvement.' });
    expect(res.statusCode).toBe(422);
    const { error } = ErrorBody.parse(res.json());
    expect(error.code).toBe('compile_failed');
    expect(error.details?.map((d) => d.code)).toEqual(['approval_required']);
    expect(ai.calls).toBe(1 + MAX_REPAIRS);
    expect(await workflowCount(on)).toBe(before);
  });

  it('REQ-106: a failed model call is a 502 compile_upstream_failed that names no key', async () => {
    answer = () => {
      throw new UpstreamError('upstream_timeout', 'transient', 'model call timed out');
    };
    const res = await post(on, { description: 'Email the customer.' });
    expect(res.statusCode).toBe(502);
    expect(ErrorBody.parse(res.json()).error.code).toBe('compile_upstream_failed');
  });

  it('REQ-101: an empty description or an extra key is a 400', async () => {
    for (const payload of [
      { description: '   ' },
      { description: 'x', workflow_id: 'wf_support_triage' },
      {},
    ]) {
      const res = await post(on, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });
});

describe('compile route with recorded answers (REQ-551)', () => {
  it('REQ-551: a replayed refusal or draft says when and on which model it was recorded', async () => {
    answer = () => REFUSAL;
    const refused = await post(rec, { description: 'Sync our Postgres table to Salesforce.' });
    expect(refused.statusCode).toBe(200);
    expect(CompileRefusalResponse.parse(refused.json()).recorded).toBe(RECORDED);
    answer = () => asWorkflow({ ...GATED_REFUND, trigger: { type: 'webhook' } });
    const drafted = await post(rec, { description: 'Refund an order after a manager approves.' });
    expect(drafted.statusCode, drafted.body).toBe(201);
    expect(CompileDraftResponse.parse(drafted.json()).recorded).toBe(RECORDED);
  });

  it('REQ-551: a live answer carries no recorded field', async () => {
    answer = () => REFUSAL;
    const res = await post(on, { description: 'Sync our Postgres table to Salesforce.' });
    expect(res.json()).not.toHaveProperty('recorded');
  });
});

describe('clarifying questions (REQ-328)', () => {
  const draft = { ...GATED_REFUND, trigger: { type: 'webhook' } };
  const withQuestions = (questions: unknown) =>
    JSON.stringify({ kind: 'workflow', explanation: 'Gated refund.', questions, workflow: draft });

  it('REQ-328: with questions on, a draft carries the questions the model asked', async () => {
    answer = () => withQuestions(['Who approves refunds?', 'Over what amount?']);
    const res = await post(asking, { description: 'Refund big orders after approval.' });
    expect(res.statusCode, res.body).toBe(201);
    expect(CompileDraftResponse.parse(res.json()).questions).toEqual([
      'Who approves refunds?',
      'Over what amount?',
    ]);
  });

  it('REQ-328: off, or with none asked, a draft has no questions field', async () => {
    answer = () => withQuestions(['Who approves refunds?']);
    const off = await post(on, { description: 'Refund big orders after approval.' });
    expect(off.statusCode, off.body).toBe(201);
    expect(off.json()).not.toHaveProperty('questions');
    answer = () => withQuestions([]);
    const none = await post(asking, { description: 'Refund big orders after approval.' });
    expect(none.statusCode, none.body).toBe(201);
    expect(none.json()).not.toHaveProperty('questions');
  });
});

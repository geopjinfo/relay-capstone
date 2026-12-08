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
import type { CompileFn } from '../../../src/services/compile-service.js';
import { AUTH, catalogJson, startApi, type ApiHarness } from '../../support/api-harness.js';

// POST /workflows/{id}/builder/draft/compile (REQ-562) through the real route, services and
// compiler library, with a scripted model: the description lands in the builder draft only.

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const SECRET = 'whsec_describe_1';
const catalog = loadCatalog(catalogJson);

let answer: (req: AiRequest) => string = () => '';
const ai: AiProvider = {
  complete(request: AiRequest): Promise<AiResponse> {
    return Promise.resolve({
      text: answer(request),
      usage: { prompt: 1, completion: 1 },
      model: request.model,
      finishReason: 'stop',
    });
  },
};
const bound: CompileFn = (description, identity) =>
  compile(description, {
    ai,
    catalog,
    model: 'test-model',
    maxTokens: 2048,
    timeoutMs: 5_000,
    identity,
  });

const COMPILED = JSON.stringify({
  kind: 'workflow',
  explanation: 'Tell support about each order.',
  workflow: {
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
  },
});
const REFUSAL = JSON.stringify({
  kind: 'refusal',
  reason: 'No CRM node.',
  missing_capabilities: ['salesforce update'],
});

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [on, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' }, compile: bound }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi({ compile: bound }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close()]);
});

const call = (
  h: ApiHarness,
  method: 'GET' | 'POST',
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

  it('REQ-562: a refusal answers 200 and writes no draft', async () => {
    await published(on, 'wf_desc_refuse');
    answer = () => REFUSAL;
    const res = await describeInto(on, 'wf_desc_refuse', '0');
    expect(res.statusCode).toBe(200);
    expect(CompileRefusalResponse.parse(res.json()).refusal.missing_capabilities).toEqual([
      'salesforce update',
    ]);
    expect((await readDraft(on, 'wf_desc_refuse')).draft).toBeNull();
  });

  it('REQ-562: a broken answer is 422 compile_failed and a failed model call 502, with no draft', async () => {
    await published(on, 'wf_desc_fail');
    answer = () => '{"kind":"workflow"}';
    const broken = await describeInto(on, 'wf_desc_fail', '0');
    expect(broken.statusCode).toBe(422);
    expect(errorCode(broken.body)).toBe('compile_failed');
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
    expect((await describeInto(graded, 'wf_desc_graded', '0')).statusCode).toBe(404);
  });
});

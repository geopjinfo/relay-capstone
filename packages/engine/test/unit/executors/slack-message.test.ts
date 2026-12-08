import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { SLACK_API_ORIGIN, slackMessageExecutor } from '../../../src/executors/slack-message.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const AUTH = { authorization: { $connection: 'slack_bot' } };

function definition(params: Record<string, unknown>): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_slack',
    name: 'Slack',
    trigger: { type: 'manual' },
    entry: 'post',
    limits: { max_steps: 5 },
    nodes: [{ id: 'post', type: 'slack_message', params, next: null }],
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
    currentNodeId: 'post',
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
  input: { ...step.input, auth: { authorization: 'Bearer xoxb-test' } },
});

const posted = (body: Record<string, unknown>) => ({
  status: 200,
  body: { ok: true, ...body },
  replayed: false,
});

describe('slack_message step', () => {
  it('REQ-487: posts the rendered text to the channel with chat.postMessage, as a side effect with the step key', async () => {
    const step = planned(
      { auth: AUTH, channel: '#ops', text: 'Order {{trigger.body.id}} needs a look' },
      { id: 'ord_1' },
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer(
      posted({ channel: 'C024BE91L', ts: '1503435956.000247' }),
    );
    const result = await slackMessageExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: `${SLACK_API_ORIGIN}/api/chat.postMessage`,
        headers: { authorization: 'Bearer xoxb-test' },
        body: { channel: '#ops', text: 'Order ord_1 needs a look' },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { channel: 'C024BE91L', ts: '1503435956.000247' },
      attempts: [{ kind: 'http_call', status: 200, replayed: false }],
    });
  });

  it('REQ-487: a reply goes into the thread its thread_ts names, and the output says so', async () => {
    const client = new FakeSideEffectClient().answer(
      posted({ channel: 'C1', ts: '2.000', message: { thread_ts: '1.000' } }),
    );
    const step = planned({ auth: AUTH, channel: 'C1', text: 'done', thread_ts: '1.000' });
    const result = await slackMessageExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests[0]?.body).toEqual({ channel: 'C1', text: 'done', thread_ts: '1.000' });
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { channel: 'C1', ts: '2.000', thread_ts: '1.000' },
    });
  });

  it("REQ-487: Slack's ok:false fails the step; a refusal is permanent, a Slack outage is retried", async () => {
    const run = async (error: string) => {
      const client = new FakeSideEffectClient().answer({
        status: 200,
        body: { ok: false, error },
        replayed: false,
      });
      return slackMessageExecutor({ client }).execute(
        opened(planned({ auth: AUTH, channel: 'C1', text: 'x' })),
        ctx,
      );
    };
    expect(await run('channel_not_found')).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'upstream_http',
        message: 'Slack refused the message: channel_not_found',
        status: 200,
        body: { ok: false, error: 'channel_not_found' },
      },
      attempts: [{ kind: 'http_call', status: 200, errorCode: 'upstream_http' }],
    });
    expect(await run('invalid_auth')).toMatchObject({
      class: 'permanent',
      error: { code: 'connection_unusable' },
    });
    for (const outage of ['service_unavailable', 'ratelimited'])
      expect(await run(outage), outage).toMatchObject({
        class: 'transient',
        error: { code: 'upstream_http' },
      });
    // Slack says part of the call may have gone through, so a retry could post twice.
    for (const maybePosted of ['internal_error', 'fatal_error'])
      expect(await run(maybePosted), maybePosted).toMatchObject({ class: 'permanent' });
  });

  it('REQ-487: an HTTP failure keeps the client’s class, and an answer without ok is invalid', async () => {
    const busy = new UpstreamError('upstream_http', 'transient', 'HTTP 429', {
      status: 429,
      body: {},
    });
    const step = opened(planned({ auth: AUTH, channel: 'C1', text: 'x' }));
    const throttled = await slackMessageExecutor({
      client: new FakeSideEffectClient().answer(busy),
    }).execute(step, ctx);
    expect(throttled).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_http', status: 429 },
    });
    // A 500 may come after Slack posted, so it isn't retried (D-1536).
    const broken = await slackMessageExecutor({
      client: new FakeSideEffectClient().answer(
        new UpstreamError('upstream_http', 'transient', 'HTTP 500', { status: 500, body: {} }),
      ),
    }).execute(step, ctx);
    expect(broken).toMatchObject({ kind: 'failed', class: 'permanent', error: { status: 500 } });
    const odd = await slackMessageExecutor({
      client: new FakeSideEffectClient().answer({ status: 200, body: 'ok', replayed: false }),
    }).execute(step, ctx);
    expect(odd).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'upstream_invalid_response' },
    });
  });

  it('REQ-487: text that renders empty or past 40,000 characters, or a blank channel, sends nothing', async () => {
    for (const [params, message] of [
      [{ channel: 'C1', text: '{{trigger.body.none}}' }, 'text is empty'],
      [{ channel: 'C1', text: '{{trigger.body.long}}' }, 'text is over 40000 characters'],
      [{ channel: '{{trigger.body.none}}', text: 'x' }, 'channel is empty'],
    ] as const) {
      const client = new FakeSideEffectClient();
      const step = opened(
        planned({ auth: AUTH, ...params }, { none: '', long: 'x'.repeat(40_001) }),
      );
      expect(await slackMessageExecutor({ client }).execute(step, ctx)).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_params', message },
      });
      expect(client.requests).toEqual([]);
    }
  });

  it('REQ-487: without an opened credential in auth the step sends nothing', async () => {
    const client = new FakeSideEffectClient();
    const result = await slackMessageExecutor({ client }).execute(
      planned({ auth: AUTH, channel: 'C1', text: 'x' }),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'connection_unusable' },
    });
    expect(client.requests).toEqual([]);
  });
});

describe('slack_message publish checks', () => {
  const errors = (params: Record<string, unknown>, connections = true) => {
    const res = validateDefinition(definition(params), pack, { extension, connections });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };

  it('REQ-487: publish needs exactly one auth header, authorization, holding a connection reference', () => {
    expect(errors({ auth: AUTH, channel: '#ops', text: 'hi' })).toEqual([]);
    expect(
      errors({ auth: { Authorization: { $connection: 'slack_bot' } }, channel: 'C', text: 'x' }),
    ).toEqual([]);
    expect(errors({ auth: { authorization: 'Bearer xoxb-1' }, channel: 'C', text: 'x' })).toEqual([
      expect.arrayContaining(['invalid_connection_ref', 'nodes.0.params.auth.authorization']),
    ]);
    expect(
      errors({ auth: { 'x-token': { $connection: 'slack_bot' } }, channel: 'C', text: 'x' }),
    ).toEqual([
      [
        'invalid_connection_ref',
        'nodes.0.params.auth',
        'slack_message sends one credential, as auth.authorization from a bearer connection',
      ],
    ]);
    expect(errors({ auth: AUTH, channel: 'C', text: 'x' }, false)).toEqual([
      expect.arrayContaining(['invalid_connection_ref', 'nodes.0.params.auth']),
    ]);
  });

  it('REQ-487: publish refuses a templated token and a connection reference outside auth', () => {
    expect(
      errors({ auth: { authorization: 'Bearer {{trigger.body.token}}' }, channel: 'C', text: 'x' }),
    ).toEqual([
      expect.arrayContaining(['invalid_connection_ref', 'nodes.0.params.auth.authorization']),
    ]);
    const misplaced = errors({ auth: AUTH, channel: 'C', text: { $connection: 'slack_bot' } });
    expect(misplaced.length).toBeGreaterThan(0);
    expect(misplaced.map((e) => e[1])).toContain('nodes.0.params.text');
    const inChannel = errors({ auth: AUTH, channel: { $connection: 'slack_bot' }, text: 'x' });
    expect(inChannel.map((e) => e[1])).toContain('nodes.0.params.channel');
  });

  it('REQ-487: a value that renders to an object is refused by name, and an answer without ts is invalid', async () => {
    const odd = await slackMessageExecutor({ client: new FakeSideEffectClient() }).execute(
      opened(planned({ auth: AUTH, channel: 'C1', text: { a: 1 } })),
      ctx,
    );
    expect(odd).toMatchObject({
      kind: 'failed',
      error: { code: 'invalid_params', message: 'text is not text' },
    });
    const noTs = await slackMessageExecutor({
      client: new FakeSideEffectClient().answer({
        status: 200,
        body: { ok: true },
        replayed: false,
      }),
    }).execute(opened(planned({ auth: AUTH, channel: 'C1', text: 'x' })), ctx);
    expect(noTs).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
  });

  it('REQ-487: a run pins the connection and needs the slack_message_step feature', () => {
    const def = definition({ auth: AUTH, channel: 'C', text: 'x' });
    expect(definitionConnectionNames(def)).toEqual(['slack_bot']);
    expect(requiredFeatures({ snapshot: def })).toContain('slack_message_step');
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Run, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const HOOK_SECRET = 'relay-inbound-hook-secret';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const basic = (password: string) => `Basic ${Buffer.from(`relay:${password}`).toString('base64')}`;

function definition(id: string, trigger: Record<string, unknown> = {}) {
  return {
    id,
    name: 'Inbound email',
    trigger: { type: 'webhook', secret: HOOK_SECRET, ...trigger },
    entry: 'say',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#ops', message: 'mail {{trigger.body.subject}}' },
        next: null,
      },
    ],
  };
}

const message = (id: string, extra: Record<string, unknown> = {}) => ({
  MessageID: id,
  Date: 'Mon, 7 Dec 2026 10:00:00 +0000',
  Subject: 'Refund for order 42',
  From: 'customer@example.com',
  FromName: 'A Customer',
  FromFull: { Email: 'customer@example.com', Name: 'A Customer', MailboxHash: '' },
  ToFull: [{ Email: 'support@inbound.example.com', Name: '', MailboxHash: '' }],
  TextBody: 'Please refund order 42.',
  HtmlBody: '<p>Please refund order 42.</p>',
  StrippedTextReply: '',
  Attachments: [],
  ...extra,
});

describe('inbound email trigger (REQ-468, production, RELAY_INBOUND_EMAIL on)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_INBOUND_EMAIL: 'true',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 4).toString('base64'),
      },
    });
    const defs = [
      definition('wf_mail'),
      definition('wf_mail_big'),
      definition('wf_mail_replay'),
      definition('wf_mail_signed', { signing_secret: 'NOT_USED' }),
      {
        ...definition('wf_mail_usage'),
        usage: {
          when_to_use: 'A support email.',
          input_schema: {
            type: 'object',
            properties: { subject: { type: 'string', enum: ['Expected subject'] } },
          },
        },
      },
    ];
    for (const def of defs) {
      const created = await call('POST', '/workflows', def);
      expect(created.statusCode, created.body).toBe(201);
      const published = await call('POST', `/workflows/${def.id}/publish`);
      expect(published.statusCode, published.body).toBe(200);
    }
  });
  afterAll(async () => {
    await h.close();
  });

  const call = (method: 'POST' | 'GET', url: string, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: body === undefined ? AUTH : JSON_AUTH,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const post = (workflowId: string, body: unknown, headers: Record<string, string>) =>
    h.app.inject({
      method: 'POST',
      url: `/hooks/${workflowId}/email/postmark`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: JSON.stringify(body),
    });
  const runInput = async (runId: string) =>
    Run.parse(JSON.parse((await call('GET', `/runs/${runId}`)).body)).input;

  it("REQ-468: a Postmark post with the trigger secret as Basic auth answers 200 and the email is the run's trigger body", async () => {
    const res = await post('wf_mail', message('pm-1'), { authorization: basic(HOOK_SECRET) });
    expect(res.statusCode, res.body).toBe(200);
    const { run_id: runId } = TriggerResponse.parse(JSON.parse(res.body));
    expect(await runInput(runId)).toEqual({
      provider: 'postmark',
      message_id: 'pm-1',
      date: 'Mon, 7 Dec 2026 10:00:00 +0000',
      subject: 'Refund for order 42',
      from: { address: 'customer@example.com', name: 'A Customer' },
      to: [{ address: 'support@inbound.example.com', name: '' }],
      cc: [],
      reply_to: '',
      original_recipient: '',
      mailbox_hash: '',
      text: 'Please refund order 42.',
      html: '<p>Please refund order 42.</p>',
      stripped_reply: '',
      attachments: [],
      truncated: false,
    });
    const viaHeader = await post('wf_mail', message('pm-2'), { 'x-relay-secret': HOOK_SECRET });
    expect(viaHeader.statusCode).toBe(200);
  });

  it('REQ-468: no secret is 401 and a wrong one 403, as on /hooks', async () => {
    const none = await post('wf_mail', message('pm-3'), {});
    expect(none.statusCode).toBe(401);
    expect(errorOf(none.body).code).toBe('webhook_secret_missing');
    const wrong = await post('wf_mail', message('pm-3'), { authorization: basic('nope') });
    expect(wrong.statusCode).toBe(403);
    expect(errorOf(wrong.body).code).toBe('webhook_secret_invalid');
    const unknown = await post('wf_nope', message('pm-3'), { authorization: basic(HOOK_SECRET) });
    expect(unknown.statusCode).toBe(404);
  });

  it('REQ-468: a retried post with the same MessageID replays the first run', async () => {
    const auth = { authorization: basic(HOOK_SECRET) };
    const first = await post('wf_mail_replay', message('pm-retry'), auth);
    const again = await post('wf_mail_replay', message('pm-retry'), auth);
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
    const other = await post('wf_mail_replay', message('pm-other'), auth);
    expect(JSON.parse(other.body)).not.toEqual(JSON.parse(first.body));
  });

  it('REQ-468: a post over the plain hook limit is taken, and attachment content never reaches the run', async () => {
    const content = Buffer.alloc(2 * 1_048_576, 7).toString('base64');
    const res = await post(
      'wf_mail_big',
      message('pm-big', {
        Attachments: [
          {
            Name: 'scan.pdf',
            Content: content,
            ContentType: 'application/pdf',
            ContentLength: 2_097_152,
          },
        ],
      }),
      { authorization: basic(HOOK_SECRET) },
    );
    expect(res.statusCode, res.body).toBe(200);
    const input = await runInput(TriggerResponse.parse(JSON.parse(res.body)).run_id);
    expect(input).toMatchObject({
      attachments: [{ name: 'scan.pdf', content_type: 'application/pdf', size: 2_097_152 }],
    });
    expect(JSON.stringify(input)).not.toContain(content.slice(0, 64));
  });

  it('REQ-468: a retry of the same MessageID replays even when the parsed body differs', async () => {
    const auth = { authorization: basic(HOOK_SECRET) };
    const first = await post('wf_mail_replay', message('pm-drift'), auth);
    const drifted = await post('wf_mail_replay', message('pm-drift', { Subject: 'changed' }), auth);
    expect(drifted.statusCode).toBe(200);
    expect(drifted.headers['idempotent-replayed']).toBe('true');
    expect(JSON.parse(drifted.body)).toEqual(JSON.parse(first.body));
  });

  it('REQ-468: a NUL in the email is stripped, not refused', async () => {
    const res = await post('wf_mail', message('pm-nul', { TextBody: 'a\u0000b' }), {
      authorization: basic(HOOK_SECRET),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await runInput(TriggerResponse.parse(JSON.parse(res.body)).run_id)).toMatchObject({
      text: 'ab',
    });
  });

  it('REQ-468: over 10 MiB is 413, a signing_secret trigger refuses the post, and input_schema still applies', async () => {
    const auth = { authorization: basic(HOOK_SECRET) };
    const huge = await post(
      'wf_mail',
      message('pm-huge', { HtmlBody: 'x'.repeat(10 * 1_048_576) }),
      auth,
    );
    expect(huge.statusCode).toBe(413);
    const signed = await post('wf_mail_signed', message('pm-signed'), auth);
    expect(signed.statusCode).toBe(401);
    expect(errorOf(signed.body).code).toBe('webhook_signature_missing');
    const usage = await post('wf_mail_usage', message('pm-usage'), auth);
    expect(usage.statusCode).toBe(422);
    expect(errorOf(usage.body).code).toBe('input_invalid');
  });

  it('REQ-468: the plain hook still refuses a NUL with 400', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_mail',
      headers: { 'content-type': 'application/json', 'x-relay-secret': HOOK_SECRET },
      payload: '{"a":"x\\u0000y"}',
    });
    expect(res.statusCode).toBe(400);
  });

  it('REQ-468: a body that is not a Postmark object is 400', async () => {
    const res = await post('wf_mail', { Subject: 7 }, { authorization: basic(HOOK_SECRET) });
    expect(res.statusCode).toBe(400);
  });
});

describe('inbound email off (REQ-468)', () => {
  it('REQ-468: with the flag off the route does not exist', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const res = await h.app.inject({
        method: 'POST',
        url: '/hooks/wf_any/email/postmark',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});

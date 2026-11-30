import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition } from '../../../src/definition/definition.js';
import {
  SEND_EMAIL_TEXT_MAX,
  sendEmailExecutor,
  type SendEmailDeps,
} from '../../../src/executors/send-email.js';
import type {
  EmailMessage,
  EmailReceipt,
  EmailSendOptions,
  EmailTransport,
} from '../../../src/ports/email-transport.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };

function definition(params: Record<string, unknown>) {
  const parsed = parseDefinition({
    id: 'wf_mail',
    name: 'Mail',
    trigger: { type: 'manual' },
    entry: 'mail',
    limits: { max_steps: 5 },
    nodes: [{ id: 'mail', type: 'send_email', params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

/** Plans the send_email step; `credential` stands in for the worker opening the secret. */
function planned(
  params: Record<string, unknown>,
  body: unknown = {},
  credential?: string,
): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_1',
    definition: definition(params),
    catalog: pack,
    extension,
    stepsExecuted: 0,
    currentNodeId: 'mail',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  const step = outcome.planned;
  return credential === undefined ? step : { ...step, input: { ...step.input, credential } };
}

class FakeTransport implements EmailTransport {
  readonly name = 'fake';
  readonly sent: { message: EmailMessage; options: Omit<EmailSendOptions, 'signal'> }[] = [];
  constructor(private readonly answer: () => EmailReceipt = () => ok) {}
  send(message: EmailMessage, options: EmailSendOptions): Promise<EmailReceipt> {
    this.sent.push({
      message,
      options: { idempotencyKey: options.idempotencyKey, credential: options.credential },
    });
    return Promise.resolve(this.answer());
  }
}

const ok: EmailReceipt = { messageId: 'em_1', status: 200, replayed: false };
const params = {
  to: '{{trigger.body.email}}',
  subject: 'Hello {{trigger.body.name}}',
  text: 'Thanks for writing.\nWe will reply soon.',
};
const body = { email: 'ana@example.com', name: 'Ana' };

function executor(transport: EmailTransport | null, extra: Partial<SendEmailDeps> = {}) {
  return sendEmailExecutor({ transport, from: 'Support <support@shop.test>', ...extra });
}

describe('send_email (REQ-626)', () => {
  it('REQ-626: sends from the worker sender with the step key, and outputs the provider id', async () => {
    const transport = new FakeTransport();
    const step = planned(params, body, 're_key');
    expect(step.isSideEffect).toBe(true);
    const result = await executor(transport).execute(step, ctx);
    expect(result).toEqual({
      kind: 'succeeded',
      output: { delivered: true, message_id: 'em_1', transport: 'fake' },
      next: null,
      attempts: [{ kind: 'http_call', status: 200, replayed: false }],
    });
    expect(transport.sent).toEqual([
      {
        message: {
          from: 'Support <support@shop.test>',
          to: 'ana@example.com',
          subject: 'Hello Ana',
          text: 'Thanks for writing.\nWe will reply soon.',
        },
        options: { idempotencyKey: 'run_1:1', credential: 're_key' },
      },
    ]);
  });

  it('REQ-626: a subject collapses line breaks, so a caller cannot add a header', async () => {
    const transport = new FakeTransport();
    await executor(transport).execute(
      planned(
        { ...params, reply_to: 'help@shop.test' },
        { ...body, name: 'Ana\r\nBcc: x@evil.test' },
      ),
      ctx,
    );
    expect(transport.sent[0]?.message).toMatchObject({
      subject: 'Hello Ana Bcc: x@evil.test',
      replyTo: 'help@shop.test',
    });
    expect(transport.sent[0]?.options.credential).toBeNull();
  });

  it('REQ-626: a recipient that is not one plain address fails permanently and sends nothing', async () => {
    for (const email of ['not an address', 'a@b.test, c@d.test', 'a@b.test\r\nBcc: c@d.test', '']) {
      const transport = new FakeTransport();
      const result = await executor(transport).execute(planned(params, { ...body, email }), ctx);
      expect(result, email).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_email' },
      });
      expect(transport.sent).toEqual([]);
    }
  });

  it('REQ-626: with an allowed-domain list, any other recipient domain is refused', async () => {
    const transport = new FakeTransport();
    const send = executor(transport, { allowedDomains: ['example.com'] });
    await expect(send.execute(planned(params, body), ctx)).resolves.toMatchObject({
      kind: 'succeeded',
    });
    await expect(
      send.execute(planned(params, { ...body, email: 'eve@example.com.evil.test' }), ctx),
    ).resolves.toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'recipient_not_allowed' },
    });
    expect(transport.sent).toHaveLength(1);
  });

  it('REQ-626: a worker without a transport or a sender fails the step permanently', async () => {
    for (const deps of [
      executor(null),
      sendEmailExecutor({ transport: new FakeTransport(), from: null }),
    ]) {
      await expect(deps.execute(planned(params, body), ctx)).resolves.toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'email_unavailable' },
      });
    }
  });

  it('REQ-626: a transport failure keeps its class and leaves a record of the send', async () => {
    const failing = (err: UpstreamError) =>
      new FakeTransport(() => {
        throw err;
      });
    const busy = await executor(
      failing(
        new UpstreamError('upstream_http', 'transient', 'provider answered 429', { status: 429 }),
      ),
    ).execute(planned(params, body), ctx);
    expect(busy).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_http', status: 429 },
      attempts: [{ kind: 'http_call', status: 429, replayed: false, errorCode: 'upstream_http' }],
    });
    const refused = await executor(
      failing(
        new UpstreamError('upstream_http', 'permanent', 'provider answered 422', { status: 422 }),
      ),
    ).execute(planned(params, body), ctx);
    expect(refused).toMatchObject({ kind: 'failed', class: 'permanent' });
  });

  it('REQ-626: publish takes a credential only as a secret reference, and needs the extension', () => {
    const codes = (p: Record<string, unknown>, opts = { extension, secrets: true }) => {
      const res = validateDefinition(definition(p), pack, opts);
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    expect(codes({ ...params, credential: { $secret: 'RESEND_KEY' } })).toEqual([]);
    expect(codes({ ...params, credential: { key: 'literal' } })).toEqual([
      ['invalid_secret_ref', 'nodes.0.params.credential'],
    ]);
    expect(
      codes({ ...params, credential: { $secret: 'RESEND_KEY' } }, { extension, secrets: false }),
    ).toEqual([['invalid_secret_ref', 'nodes.0.params.credential']]);
    expect(codes(params, { extension: null, secrets: true })).toEqual([
      ['invalid_node_type', 'nodes.0.type'],
    ]);
  });

  it('REQ-626: a bad reply_to or an oversized text fails permanently and sends nothing', async () => {
    const transport = new FakeTransport();
    const send = executor(transport);
    await expect(
      send.execute(planned({ ...params, reply_to: 'a@b.test, c@d.test' }, body), ctx),
    ).resolves.toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_email' },
    });
    await expect(
      send.execute(
        planned(
          { ...params, text: '{{trigger.body.long}}' },
          { ...body, long: 'x'.repeat(SEND_EMAIL_TEXT_MAX + 1) },
        ),
        ctx,
      ),
    ).resolves.toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_email' },
    });
    expect(transport.sent).toEqual([]);
  });

  it('REQ-626: publish refuses a literal, templated or malformed credential, each once', () => {
    const codes = (credential: unknown) => {
      const res = validateDefinition(definition({ ...params, credential }), pack, {
        extension,
        secrets: true,
      });
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    const refused = [['invalid_secret_ref', 'nodes.0.params.credential']];
    expect(codes({ $secret: 'X', extra: 1 })).toEqual(refused);
    expect(codes({ $secret: '{{trigger.body.name}}' })).toEqual(refused);
    expect(codes('re_literal_key')).toEqual([['invalid_param_type', 'nodes.0.params.credential']]);
    expect(codes({ $secret: 'RESEND_KEY' })).toEqual([]);
  });
});

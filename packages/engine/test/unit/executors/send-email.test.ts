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
import {
  UpstreamError,
  type OutboundRequest,
  type SideEffectClient,
} from '../../../src/ports/side-effect-client.js';
import {
  SEND_EMAIL_ATTACHMENT_BYTES_MAX,
  SEND_EMAIL_HTML_MAX,
} from '../../../src/executors/send-email-params.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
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

/** Answers each GET from `files` by URL; a URL it doesn't know throws what `fail` gives. */
class FakeFiles implements SideEffectClient {
  readonly fetched: OutboundRequest[] = [];
  constructor(
    private readonly files: Readonly<Record<string, Uint8Array>>,
    private readonly fail: () => UpstreamError = () =>
      new UpstreamError('upstream_http', 'permanent', 'upstream answered 404', { status: 404 }),
  ) {}
  send(request: OutboundRequest): Promise<{ status: number; body: unknown; replayed: boolean }> {
    this.fetched.push(request);
    const file = this.files[request.url];
    if (file === undefined) return Promise.reject(this.fail());
    if (request.maxResponseBytes !== undefined && file.byteLength > request.maxResponseBytes) {
      return Promise.reject(
        new UpstreamError('response_too_large', 'permanent', 'upstream response is too big', {
          status: 200,
          replayed: false,
        }),
      );
    }
    return Promise.resolve({ status: 200, body: file, replayed: false });
  }
}

const pdf = new Uint8Array([37, 80, 68, 70, 0, 255]);
const png = new Uint8Array([137, 80, 78, 71]);

describe('send_email html and attachments (REQ-463)', () => {
  it("REQ-463: values a template puts into html are escaped; the author's markup is sent as written", async () => {
    const transport = new FakeTransport();
    const result = await executor(transport).execute(
      planned(
        {
          ...params,
          html: '<p class="hi">Hello {{trigger.body.name}}</p><a href="{{trigger.body.link}}">x</a>',
        },
        { ...body, name: "<img src=x onerror=alert(1)> & co's", link: '" onclick="steal()' },
      ),
      ctx,
    );
    expect(result).toMatchObject({ kind: 'succeeded' });
    expect(transport.sent[0]?.message.html).toBe(
      '<p class="hi">Hello &lt;img src=x onerror=alert(1)&gt; &amp; co&#39;s</p><a href="&quot; onclick=&quot;steal()">x</a>',
    );
    // Only html is escaped: the text body keeps the value as it is.
    expect(transport.sent[0]?.message.text).toBe(params.text);
  });

  it('REQ-463: an html over the cap fails permanently with invalid_email and sends nothing', async () => {
    const transport = new FakeTransport();
    const result = await executor(transport).execute(
      planned(
        { ...params, html: '{{trigger.body.long}}' },
        { ...body, long: 'x'.repeat(SEND_EMAIL_HTML_MAX + 1) },
      ),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_email' },
    });
    expect(transport.sent).toEqual([]);
  });

  it('REQ-463: attachments are fetched as bytes with no key or credential, sent, and only their names and sizes stored', async () => {
    const transport = new FakeTransport();
    const files = new FakeFiles({
      'https://files.test/invoice.pdf': pdf,
      'https://cdn.test/a/logo.png?sig=abc': png,
    });
    const result = await executor(transport, { attachmentClient: files }).execute(
      planned(
        {
          ...params,
          attachments: {
            'invoice.pdf': 'https://files.test/invoice.pdf',
            'logo.png': '{{trigger.body.logo}}',
          },
        },
        { ...body, logo: 'https://cdn.test/a/logo.png?sig=abc' },
        're_key',
      ),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        delivered: true,
        attachments: [
          { filename: 'invoice.pdf', bytes: pdf.byteLength },
          { filename: 'logo.png', bytes: png.byteLength },
        ],
      },
    });
    expect(
      files.fetched.map((r) => [r.method, r.url, r.headers, r.binary, r.idempotencyKey]),
    ).toEqual([
      ['GET', 'https://files.test/invoice.pdf', {}, true, undefined],
      ['GET', 'https://cdn.test/a/logo.png?sig=abc', {}, true, undefined],
    ]);
    // The budget left goes down as files arrive.
    expect(files.fetched.map((r) => r.maxResponseBytes)).toEqual([
      SEND_EMAIL_ATTACHMENT_BYTES_MAX,
      SEND_EMAIL_ATTACHMENT_BYTES_MAX - pdf.byteLength,
    ]);
    expect(transport.sent[0]?.message.attachments).toEqual([
      { filename: 'invoice.pdf', content: pdf },
      { filename: 'logo.png', content: png },
    ]);
  });

  it('REQ-463: files over the 10 MiB budget fail permanently with invalid_attachment naming the file, and nothing is sent', async () => {
    const half = new Uint8Array(SEND_EMAIL_ATTACHMENT_BYTES_MAX / 2 + 1);
    const transport = new FakeTransport();
    const files = new FakeFiles({ 'https://f.test/a': half, 'https://f.test/b': half });
    const result = await executor(transport, { attachmentClient: files }).execute(
      planned(
        { ...params, attachments: { 'a.bin': 'https://f.test/a', 'b.bin': 'https://f.test/b' } },
        body,
      ),
      ctx,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'invalid_attachment',
        message: `attachment b.bin takes the files over ${String(SEND_EMAIL_ATTACHMENT_BYTES_MAX)} bytes in all`,
      },
    });
    expect(transport.sent).toEqual([]);
  });

  it('REQ-463: a fetch that fails keeps its class and names the file, so a timeout retries; nothing is sent', async () => {
    const transport = new FakeTransport();
    const slow = new FakeFiles(
      {},
      () => new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out'),
    );
    const timedOut = await executor(transport, { attachmentClient: slow }).execute(
      planned({ ...params, attachments: { 'a.pdf': 'https://f.test/a' } }, body),
      ctx,
    );
    expect(timedOut).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_timeout', message: 'attachment a.pdf: upstream call timed out' },
    });
    const down = await executor(transport, {
      attachmentClient: new FakeFiles(
        {},
        () =>
          new UpstreamError('upstream_http', 'transient', 'upstream answered 503', {
            status: 503,
            body: '<html>a large error page</html>',
          }),
      ),
    }).execute(planned({ ...params, attachments: { 'a.pdf': 'https://f.test/a' } }, body), ctx);
    // The file host's body is never kept, and no attempt reads as the provider's answer.
    expect(down).toEqual({
      kind: 'failed',
      class: 'transient',
      error: {
        code: 'upstream_http',
        status: 503,
        message: 'attachment a.pdf: upstream answered 503',
      },
    });
    const missing = await executor(transport, { attachmentClient: new FakeFiles({}) }).execute(
      planned({ ...params, attachments: { 'a.pdf': 'https://f.test/a' } }, body),
      ctx,
    );
    expect(missing).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'upstream_http',
        status: 404,
        message: 'attachment a.pdf: upstream answered 404',
      },
    });
    expect(transport.sent).toEqual([]);
  });

  it('REQ-463: a templated URL that is not http or https, or a worker that cannot fetch, fails before any send', async () => {
    const transport = new FakeTransport();
    const files = new FakeFiles({});
    for (const url of ['file:///etc/passwd', 'not a url', 'ftp://f.test/a']) {
      const result = await executor(transport, { attachmentClient: files }).execute(
        planned({ ...params, attachments: { 'a.pdf': '{{trigger.body.url}}' } }, { ...body, url }),
        ctx,
      );
      expect(result, url).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_attachment' },
      });
    }
    expect(files.fetched).toEqual([]);
    const noClient = await executor(transport).execute(
      planned({ ...params, attachments: { 'a.pdf': 'https://f.test/a' } }, body),
      ctx,
    );
    expect(noClient).toMatchObject({ kind: 'failed', error: { code: 'email_unavailable' } });
    expect(transport.sent).toEqual([]);
  });

  it('REQ-463: publish refuses too many files, bad names, non-strings and literal non-http URLs', () => {
    const errors = (attachments: unknown) => {
      const res = validateDefinition(definition({ ...params, attachments }), pack, {
        extension,
        secrets: true,
      });
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    expect(errors({ 'a.pdf': 'https://f.test/a', 'b.pdf': '{{trigger.body.url}}' })).toEqual([]);
    const eleven = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`f${String(i)}.txt`, 'https://f.test/x']),
    );
    expect(errors(eleven)).toEqual([['invalid_param_type', 'nodes.0.params.attachments']]);
    for (const name of [
      '',
      ' ',
      '.',
      '..',
      'a/b.pdf',
      'a\\b.pdf',
      'a\nb.pdf',
      'a\u0085b.pdf',
      'invoice\u202efdp.exe',
      'x'.repeat(256),
    ]) {
      expect(errors({ [name]: 'https://f.test/a' }), JSON.stringify(name)).toEqual([
        ['invalid_param_type', 'nodes.0.params.attachments'],
      ]);
    }
    expect(errors({ 'a.pdf': 42 })).toEqual([['invalid_param_type', 'nodes.0.params.attachments']]);
    expect(errors({ 'a.pdf': 'file:///etc/passwd' })).toEqual([
      ['invalid_param_type', 'nodes.0.params.attachments'],
    ]);
    // A scheme written before the first template must already be http or https.
    expect(errors({ 'a.pdf': 'ftp://files.test/{{trigger.body.id}}' })).toEqual([
      ['invalid_param_type', 'nodes.0.params.attachments'],
    ]);
    expect(errors({ 'a.pdf': 'https://files.test/{{trigger.body.id}}' })).toEqual([]);
    expect(errors({})).toEqual([]);
    expect(errors(['https://f.test/a'])).toEqual([
      ['invalid_param_type', 'nodes.0.params.attachments'],
    ]);
    // A template in a URL must still point at a node that exists.
    expect(errors({ 'a.pdf': '{{nodes.ghost.output.url}}' })).toEqual([
      ['dangling_reference', 'nodes.0.params.attachments'],
    ]);
  });

  it('REQ-463: a run whose send_email uses html or attachments needs send_email_rich', () => {
    const trigger = { type: 'manual' };
    const mail = (extra: Record<string, unknown>) => ({
      id: 'mail',
      type: 'send_email',
      params: { ...params, ...extra },
      next: null,
    });
    expect(requiredFeatures({ snapshot: { trigger, nodes: [mail({})] } })).toEqual([
      'send_email_step',
    ]);
    expect(
      requiredFeatures({ snapshot: { trigger, nodes: [mail({ html: '<p>x</p>' })] } }),
    ).toEqual(['send_email_rich', 'send_email_step']);
    expect(
      requiredFeatures({
        snapshot: { trigger, nodes: [mail({ attachments: { 'a.pdf': 'https://f.test/a' } })] },
      }),
    ).toEqual(['send_email_rich', 'send_email_step']);
  });

  it('REQ-463: an empty attachments object is no attachments: nothing fetched, no output field, no new feature', async () => {
    const transport = new FakeTransport();
    const result = await executor(transport).execute(
      planned({ ...params, attachments: {} }, body),
      ctx,
    );
    expect(result).toMatchObject({ kind: 'succeeded' });
    expect(result.kind === 'succeeded' ? result.output : null).toEqual({
      delivered: true,
      message_id: 'em_1',
      transport: 'fake',
    });
    expect(transport.sent[0]?.message).not.toHaveProperty('attachments');
    expect(
      requiredFeatures({
        snapshot: {
          trigger: { type: 'manual' },
          nodes: [{ type: 'send_email', params: { ...params, attachments: {} } }],
        },
      }),
    ).toEqual(['send_email_step']);
  });
});

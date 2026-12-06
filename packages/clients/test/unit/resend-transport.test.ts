import { describe, expect, it } from 'vitest';
import {
  UpstreamError,
  type OutboundRequest,
  type OutboundResponse,
  type SideEffectClient,
} from '@relay/engine';
import { ResendTransport } from '../../src/email/resend-transport.js';

class Fake implements SideEffectClient {
  readonly requests: OutboundRequest[] = [];
  constructor(private readonly answer: () => OutboundResponse) {}
  send(request: OutboundRequest): Promise<OutboundResponse> {
    this.requests.push(request);
    return Promise.resolve(this.answer());
  }
}

const message = {
  from: 'Support <support@shop.test>',
  to: 'ana@example.com',
  subject: 'Hello',
  text: 'Thanks.',
};
const options = {
  idempotencyKey: 'run_1:3',
  credential: 're_test_key',
  signal: new AbortController().signal,
};

describe('Resend transport (REQ-626)', () => {
  it('REQ-626: posts to /emails with the key as bearer and the step key as Idempotency-Key', async () => {
    const client = new Fake(() => ({ status: 200, body: { id: 'em_42' }, replayed: false }));
    const transport = new ResendTransport({ client, baseUrl: 'https://resend.test/' });
    await expect(
      transport.send({ ...message, replyTo: 'help@shop.test' }, options),
    ).resolves.toEqual({ messageId: 'em_42', status: 200, replayed: false });
    expect(transport.name).toBe('resend');
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: 'https://resend.test/emails',
        headers: { authorization: 'Bearer re_test_key' },
        body: {
          from: 'Support <support@shop.test>',
          to: ['ana@example.com'],
          subject: 'Hello',
          text: 'Thanks.',
          reply_to: 'help@shop.test',
        },
        idempotencyKey: 'run_1:3',
      },
    ]);
  });

  it('REQ-626: defaults to the Resend api and leaves reply_to out when unset', async () => {
    const client = new Fake(() => ({ status: 200, body: { id: 'em_1' }, replayed: false }));
    await new ResendTransport({ client }).send(message, options);
    expect(client.requests[0]?.url).toBe('https://api.resend.com/emails');
    expect(client.requests[0]?.body).not.toHaveProperty('reply_to');
  });

  it('REQ-626: no credential is refused before anything is sent', async () => {
    const client = new Fake(() => ({ status: 200, body: { id: 'x' }, replayed: false }));
    const err = await new ResendTransport({ client })
      .send(message, { ...options, credential: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ code: 'invalid_request', class: 'permanent' });
    expect(client.requests).toEqual([]);
  });

  it('REQ-626: a 2xx without an id is an invalid response that keeps its status', async () => {
    const client = new Fake(() => ({ status: 200, body: { ok: true }, replayed: false }));
    const err = await new ResendTransport({ client })
      .send(message, options)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'upstream_invalid_response',
      class: 'permanent',
      status: 200,
    });
  });

  it("REQ-626: the client's failure passes through with its class", async () => {
    const busy = new UpstreamError('upstream_http', 'transient', 'upstream answered 429', {
      status: 429,
    });
    const client: SideEffectClient = { send: () => Promise.reject(busy) };
    await expect(new ResendTransport({ client }).send(message, options)).rejects.toBe(busy);
  });

  it('REQ-626: a 409 for the same key still in flight is transient; any other 409 stays permanent', async () => {
    const conflict = (name: string): SideEffectClient => ({
      send: () =>
        Promise.reject(
          new UpstreamError('upstream_http', 'permanent', 'upstream answered 409', {
            status: 409,
            body: { name, message: 'm' },
          }),
        ),
    });
    const inFlight = await new ResendTransport({
      client: conflict('concurrent_idempotent_requests'),
    })
      .send(message, options)
      .catch((e: unknown) => e);
    expect(inFlight).toMatchObject({ code: 'upstream_http', class: 'transient', status: 409 });
    const changed = await new ResendTransport({ client: conflict('invalid_idempotent_request') })
      .send(message, options)
      .catch((e: unknown) => e);
    expect(changed).toMatchObject({ class: 'permanent', status: 409 });
  });

  it('REQ-626: a refused key leaves an error whose body never holds the key', async () => {
    const client: SideEffectClient = {
      send: () =>
        Promise.reject(
          new UpstreamError('upstream_http', 'permanent', 'upstream answered 401', {
            status: 401,
            body: { name: 'missing_api_key', message: 'API key is invalid' },
          }),
        ),
    };
    const err = await new ResendTransport({ client })
      .send(message, options)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ class: 'permanent', status: 401 });
    expect(JSON.stringify(err)).not.toContain('re_test_key');
    expect(err instanceof Error ? err.message : '').not.toContain('re_test_key');
  });

  it('REQ-463: sends html beside text and each attachment as base64 content with its name', async () => {
    const client = new Fake(() => ({ status: 200, body: { id: 'em_7' }, replayed: false }));
    await new ResendTransport({ client }).send(
      {
        ...message,
        html: '<p>Thanks.</p>',
        attachments: [{ filename: 'invoice.pdf', content: new Uint8Array([0, 255, 37, 80]) }],
      },
      options,
    );
    expect(client.requests[0]?.body).toEqual({
      from: 'Support <support@shop.test>',
      to: ['ana@example.com'],
      subject: 'Hello',
      text: 'Thanks.',
      html: '<p>Thanks.</p>',
      attachments: [{ filename: 'invoice.pdf', content: 'AP8lUA==' }],
    });
  });
});

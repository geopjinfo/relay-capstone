import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '@relay/engine';
import {
  smtpFailure,
  SmtpTransport,
  type SmtpConnection,
  type SmtpMail,
  type SmtpMailer,
} from '../../src/email/smtp-transport.js';

const message = {
  from: 'Support <support@shop.test>',
  to: 'ana@example.com',
  subject: 'Hello',
  text: 'Thanks.',
};
const options = {
  idempotencyKey: 'run_01J:3',
  credential: 'smtp-password',
  signal: new AbortController().signal,
};

function fake(answer: (mail: SmtpMail) => Promise<{ messageId: string; response?: string }>) {
  const seen: { connection: SmtpConnection; mail: SmtpMail | null; closed: boolean }[] = [];
  const connect = (connection: SmtpConnection): SmtpMailer => {
    const entry: { connection: SmtpConnection; mail: SmtpMail | null; closed: boolean } = {
      connection,
      mail: null,
      closed: false,
    };
    seen.push(entry);
    return {
      sendMail: (mail) => {
        entry.mail = mail;
        return answer(mail);
      },
      close: () => {
        entry.closed = true;
      },
    };
  };
  return { seen, connect };
}

describe('SMTP transport (REQ-627)', () => {
  it('REQ-627: sends with the step key as Message-ID, the credential as the password, and closes', async () => {
    const f = fake((mail) =>
      Promise.resolve({ messageId: mail.messageId, response: '250 2.0.0 Ok: queued' }),
    );
    const transport = new SmtpTransport({
      url: 'smtp://relay%40shop.test@mail.shop.test:2525',
      requireTls: true,
      timeoutMs: 7_000,
      connect: f.connect,
    });
    await expect(
      transport.send({ ...message, replyTo: 'help@shop.test' }, options),
    ).resolves.toEqual({
      messageId: '<run_01J.3@shop.test>',
      status: 250,
      replayed: false,
    });
    expect(transport.name).toBe('smtp');
    expect(f.seen[0]?.mail?.signal).toBeInstanceOf(AbortSignal);
    expect(f.seen.map((e) => ({ ...e, mail: { ...e.mail, signal: undefined } }))).toEqual([
      {
        connection: {
          host: 'mail.shop.test',
          port: 2525,
          secure: false,
          requireTLS: true,
          auth: { user: 'relay@shop.test', pass: 'smtp-password' },
          connectionTimeout: 7_000,
          greetingTimeout: 7_000,
          socketTimeout: 7_000,
        },
        mail: {
          from: 'Support <support@shop.test>',
          to: 'ana@example.com',
          subject: 'Hello',
          text: 'Thanks.',
          replyTo: 'help@shop.test',
          messageId: '<run_01J.3@shop.test>',
          disableFileAccess: true,
          disableUrlAccess: true,
          signal: undefined,
        },
        closed: true,
      },
    ]);
  });

  it('REQ-627: smtps defaults to 465 with TLS from the start; no user means no auth', async () => {
    const f = fake((mail) => Promise.resolve({ messageId: mail.messageId }));
    await new SmtpTransport({
      url: 'smtps://mail.test',
      requireTls: true,
      timeoutMs: 1,
      connect: f.connect,
    }).send(message, { ...options, credential: null });
    expect(f.seen[0]?.connection).toMatchObject({ port: 465, secure: true, requireTLS: false });
    expect(f.seen[0]?.connection).not.toHaveProperty('auth');
  });

  it('REQ-627: a URL with a password, or another scheme, stops the worker at startup', () => {
    expect(
      () => new SmtpTransport({ url: 'smtp://u:p@h', requireTls: true, timeoutMs: 1 }),
    ).toThrow(/password/);
    expect(() => new SmtpTransport({ url: 'http://h', requireTls: true, timeoutMs: 1 })).toThrow(
      /smtp/,
    );
  });

  it('REQ-627: a user over smtp:// without STARTTLS stops the worker, since AUTH would go in clear', () => {
    expect(() => new SmtpTransport({ url: 'smtp://u@h', requireTls: false, timeoutMs: 1 })).toThrow(
      /RELAY_SMTP_REQUIRE_TLS/,
    );
    // No user, or TLS from the first byte, sends no password in clear.
    expect(
      () => new SmtpTransport({ url: 'smtp://h', requireTls: false, timeoutMs: 1 }),
    ).not.toThrow();
    expect(
      () => new SmtpTransport({ url: 'smtps://u@h', requireTls: false, timeoutMs: 1 }),
    ).not.toThrow();
  });

  it('REQ-627: an IDN sender domain goes into the Message-ID as punycode', async () => {
    const f = fake((mail) => Promise.resolve({ messageId: mail.messageId }));
    const receipt = await new SmtpTransport({
      url: 'smtp://h',
      requireTls: true,
      timeoutMs: 1,
      connect: f.connect,
    }).send({ ...message, from: 'Shop <support@bücher.de>' }, options);
    expect(receipt.messageId).toBe('<run_01J.3@xn--bcher-kva.de>');
  });

  it('REQ-627: a signal that already fired never connects', async () => {
    const f = fake((mail) => Promise.resolve({ messageId: mail.messageId }));
    const err = await new SmtpTransport({
      url: 'smtp://h',
      requireTls: true,
      timeoutMs: 1,
      connect: f.connect,
    })
      .send(message, { ...options, signal: AbortSignal.abort() })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    expect(f.seen).toEqual([]);
  });

  it('REQ-627: a user with no credential is refused before connecting', async () => {
    const f = fake((mail) => Promise.resolve({ messageId: mail.messageId }));
    const err = await new SmtpTransport({
      url: 'smtp://u@h',
      requireTls: true,
      timeoutMs: 1,
      connect: f.connect,
    })
      .send(message, { ...options, credential: null })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_request', class: 'permanent' });
    expect(f.seen).toEqual([]);
  });

  it('REQ-627: 4xx and a lost connection are transient, 5xx permanent except 503', () => {
    const replyErr = (responseCode: number) =>
      Object.assign(new Error('x'), { code: 'EENVELOPE', responseCode });
    expect([421, 450, 451, 503, 550, 554, 535].map((c) => smtpFailure(replyErr(c)).class)).toEqual([
      'transient',
      'transient',
      'transient',
      'transient',
      'permanent',
      'permanent',
      'permanent',
    ]);
    expect(smtpFailure(replyErr(550))).toMatchObject({ code: 'upstream_http', status: 550 });
    expect(smtpFailure(Object.assign(new Error('t'), { code: 'ETIMEDOUT' }))).toMatchObject({
      code: 'upstream_timeout',
      class: 'transient',
    });
    expect(smtpFailure(Object.assign(new Error('c'), { code: 'ECONNECTION' }))).toMatchObject({
      code: 'upstream_network',
      class: 'transient',
    });
    expect(smtpFailure(Object.assign(new Error('a'), { code: 'EABORT' }))).toMatchObject({
      code: 'upstream_timeout',
      class: 'transient',
    });
    // A dropped handshake may clear; a bad certificate won't.
    expect(
      smtpFailure(Object.assign(new Error('Connection closed'), { code: 'ETLS' })),
    ).toMatchObject({ code: 'upstream_network', class: 'transient' });
    const cert = new Error('Error initiating TLS - certificate has expired');
    expect(smtpFailure(Object.assign(cert, { code: 'ETLS' }))).toMatchObject({
      code: 'upstream_network',
      class: 'permanent',
    });
    expect(smtpFailure(Object.assign(new Error('m'), { code: 'EMESSAGE' }))).toMatchObject({
      code: 'invalid_request',
      class: 'permanent',
    });
  });

  it('REQ-627: a failed send is thrown as UpstreamError and still closes the connection', async () => {
    const f = fake(() => Promise.reject(Object.assign(new Error('busy'), { responseCode: 451 })));
    const err = await new SmtpTransport({
      url: 'smtp://h:25',
      requireTls: false,
      timeoutMs: 1,
      connect: f.connect,
    })
      .send(message, options)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ class: 'transient', status: 451 });
    expect(f.seen[0]?.closed).toBe(true);
  });

  it('REQ-627: server text in any error is bounded and has no control characters', () => {
    const banner = Object.assign(
      new Error(`Invalid greeting: SSH-2.0\u001b${'x'.repeat(50_000)}`),
      {
        code: 'EPROTOCOL',
      },
    );
    const refused = smtpFailure(banner);
    expect(refused).toMatchObject({ code: 'invalid_request', class: 'permanent' });
    expect(refused.message.length).toBeLessThan(260);
    expect(refused.message).not.toContain('\u001b');
  });

  it('REQ-627: the server reply names the refusal, without control characters', () => {
    const err = Object.assign(new Error('x'), {
      code: 'EENVELOPE',
      responseCode: 554,
      command: 'RCPT TO',
      response: '554 5.7.1 Relay access denied\r\n',
    });
    expect(smtpFailure(err).message).toBe(
      'SMTP server answered 554 (RCPT TO: 554 5.7.1 Relay access denied)',
    );
  });
});

describe('SMTP transport against a real socket (REQ-627)', () => {
  let server: Server | null = null;
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await new Promise<void>((resolve) => {
      if (server === null) resolve();
      else
        server.close(() => {
          resolve();
        });
    });
    server = null;
  });

  /** A server that accepts and never greets, so a send waits until something stops it. */
  async function silentServer(): Promise<number> {
    const s = createServer((socket) => sockets.push(socket));
    server = s;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const address = s.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  it('REQ-627: an abort mid-send drops the connection at once, not at the timeout', async () => {
    const port = await silentServer();
    const transport = new SmtpTransport({
      url: `smtp://127.0.0.1:${String(port)}`,
      requireTls: false,
      timeoutMs: 30_000,
    });
    const controller = new AbortController();
    const started = Date.now();
    const sending = transport
      .send(message, { ...options, credential: null, signal: controller.signal })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    const err = await sending;
    expect(err).toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('REQ-627: a server that answers each wait just in time hits the whole-send deadline', async () => {
    // Greets, then keeps an EHLO reply open with a continuation line every 100 ms: no single
    // wait ever times out, so only the deadline (3 x 300 ms) ends it.
    const s = createServer((socket) => {
      sockets.push(socket);
      socket.write('220 slow.test ESMTP\r\n');
      socket.once('data', () => {
        const tick = setInterval(() => socket.write('250-still thinking\r\n'), 100);
        socket.on('close', () => {
          clearInterval(tick);
        });
      });
    });
    server = s;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const address = s.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const started = Date.now();
    const err = await new SmtpTransport({
      url: `smtp://127.0.0.1:${String(address.port)}`,
      requireTls: false,
      timeoutMs: 300,
    })
      .send(message, { ...options, credential: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    expect(err instanceof Error ? err.message : '').toMatch(/deadline/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(850);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

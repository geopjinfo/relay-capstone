import { describe, expect, it } from 'vitest';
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
    expect(f.seen).toEqual([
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
});

import type { ClaimedOutboxEmail, EmailOutboxRepository } from '@relay/db';
import { UpstreamError, type EmailMessage, type EmailSendOptions } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_EMAIL_RETRY_SECONDS,
  createAccountEmailSender,
} from '../../../src/services/account-email-sender.js';

const log = pino({ level: 'silent' });

type Outbox = Pick<
  EmailOutboxRepository,
  'claim' | 'markSent' | 'retryLater' | 'markFailed' | 'release' | 'purgeSettled'
>;

function email(attempt = 1): ClaimedOutboxEmail {
  return {
    id: 'eml_00000000-0000-4000-8000-000000000001',
    template: 'reset_password',
    to: 'a@example.com',
    subject: 'Reset your password',
    text: 'link',
    html: null,
    attempt,
  };
}

function fakeOutbox(claimed: ClaimedOutboxEmail[]) {
  const calls: string[] = [];
  const outbox: Outbox = {
    claim: () => Promise.resolve(claimed),
    markSent: (id, owner, msg) => (calls.push(`sent ${owner} ${msg}`), Promise.resolve(true)),
    retryLater: (id, owner, wait, err) => (
      calls.push(`retry ${String(wait)} ${err}`),
      Promise.resolve(true)
    ),
    markFailed: (id, owner, err) => (calls.push(`failed ${err}`), Promise.resolve(true)),
    release: () => (calls.push('release'), Promise.resolve(true)),
    purgeSettled: () => Promise.resolve(0),
  };
  return { outbox, calls };
}

function transport(result: () => Promise<{ messageId: string }>) {
  const sends: Array<{ message: EmailMessage; options: EmailSendOptions }> = [];
  return {
    sends,
    transport: {
      name: 'fake',
      send: async (message: EmailMessage, options: EmailSendOptions) => {
        sends.push({ message, options });
        const r = await result();
        return { messageId: r.messageId, status: 200, replayed: false };
      },
    },
  };
}

const base = {
  from: 'Relay <no-reply@relay.example>',
  credential: 'key',
  timeoutMs: 1_000,
  owner: 'w1',
  log,
};

describe('account email sender', () => {
  it('REQ-728: sends with the outbox id as the idempotency key and marks it sent', async () => {
    const { outbox, calls } = fakeOutbox([email()]);
    const t = transport(() => Promise.resolve({ messageId: 'msg_1' }));
    const sender = createAccountEmailSender({ ...base, outbox, transport: t.transport });
    expect(await sender.pass()).toBe(1);
    expect(t.sends[0]?.options.idempotencyKey).toBe(email().id);
    expect(t.sends[0]?.options.credential).toBe('key');
    expect(t.sends[0]?.message).toEqual({
      from: base.from,
      to: 'a@example.com',
      subject: 'Reset your password',
      text: 'link',
    });
    expect(calls).toEqual(['sent w1 msg_1']);
  });

  it('REQ-728: a transient failure retries on the schedule, then gives up', async () => {
    const timeout = () =>
      Promise.reject(
        new UpstreamError('upstream_timeout', 'transient', 'timed out to a@example.com'),
      );
    const first = fakeOutbox([email(1)]);
    await createAccountEmailSender({
      ...base,
      outbox: first.outbox,
      transport: transport(timeout).transport,
    }).pass();
    expect(first.calls).toEqual([
      `retry ${String(ACCOUNT_EMAIL_RETRY_SECONDS[0])} upstream_timeout (transient)`,
    ]);
    const last = fakeOutbox([email(ACCOUNT_EMAIL_RETRY_SECONDS.length + 1)]);
    await createAccountEmailSender({
      ...base,
      outbox: last.outbox,
      transport: transport(timeout).transport,
    }).pass();
    expect(last.calls).toEqual(['failed upstream_timeout (transient)']);
  });

  it('REQ-728: a permanent failure fails at once and the recorded reason never quotes the address', async () => {
    const { outbox, calls } = fakeOutbox([email()]);
    const t = transport(() =>
      Promise.reject(new UpstreamError('upstream_http', 'permanent', 'a@example.com rejected')),
    );
    await createAccountEmailSender({ ...base, outbox, transport: t.transport }).pass();
    expect(calls).toEqual(['failed upstream_http (permanent)']);
    expect(calls.join()).not.toContain('a@example.com');
  });

  it('REQ-728: a send that went but failed to record is left to replay, never marked failed', async () => {
    const { outbox, calls } = fakeOutbox([email()]);
    outbox.markSent = () => Promise.reject(new Error('connection terminated'));
    const t = transport(() => Promise.resolve({ messageId: 'msg_1' }));
    await createAccountEmailSender({ ...base, outbox, transport: t.transport }).pass();
    expect(t.sends).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('REQ-728: one settle that throws does not end the pass before the other sends finish', async () => {
    const { outbox, calls } = fakeOutbox([email(), { ...email(), id: 'eml_2' }]);
    let n = 0;
    outbox.markSent = (id) => {
      n += 1;
      return n === 1
        ? Promise.reject(new Error('boom'))
        : (calls.push(`sent ${id}`), Promise.resolve(true));
    };
    const t = transport(() => Promise.resolve({ messageId: 'm' }));
    expect(await createAccountEmailSender({ ...base, outbox, transport: t.transport }).pass()).toBe(
      2,
    );
    expect(calls).toEqual(['sent eml_2']);
  });

  it('REQ-728: shutdown hands a cut-short send back uncounted', async () => {
    const stop = new AbortController();
    const { outbox, calls } = fakeOutbox([email()]);
    const t = transport(() => {
      stop.abort();
      return Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'aborted'));
    });
    await createAccountEmailSender({
      ...base,
      outbox,
      transport: t.transport,
      shutdown: stop.signal,
    }).pass();
    expect(calls).toEqual(['release']);
  });

  it('REQ-728: with no transport or sender nothing is claimed, so emails wait', async () => {
    const { outbox, calls } = fakeOutbox([email()]);
    expect(await createAccountEmailSender({ ...base, outbox, transport: null }).pass()).toBe(0);
    const t = transport(() => Promise.resolve({ messageId: 'm' }));
    expect(
      await createAccountEmailSender({
        ...base,
        from: null,
        outbox,
        transport: t.transport,
      }).pass(),
    ).toBe(0);
    expect(calls).toEqual([]);
    expect(t.sends).toEqual([]);
  });
});

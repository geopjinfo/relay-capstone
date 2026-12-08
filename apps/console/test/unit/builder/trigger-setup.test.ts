import { describe, expect, it } from 'vitest';
import {
  asInput,
  cronInWords,
  curlExample,
  fireTimeText,
  newSecret,
  nextFireTimes,
  sampleFor,
  switchTrigger,
  vendorScheme,
} from '../../../src/builder/trigger-setup.js';

describe('trigger setup (REQ-329)', () => {
  it('REQ-329: a new secret is 32 random bytes as base64url, different each time', () => {
    expect(newSecret((n) => new Uint8Array(n).fill(0xfb))).toBe(
      '-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_s',
    );
    const a = newSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSecret()).not.toBe(a);
  });

  it('REQ-329: switching type drops keys only the old type takes and fills the new one’s', () => {
    const webhook = {
      type: 'webhook',
      secret: '[Redacted]',
      signing_secret: 'hooks',
      dedupe: true,
      priority: 'high',
    };
    expect(switchTrigger(webhook, 'schedule', () => 'x')).toEqual({
      type: 'schedule',
      cron: '0 9 * * 1-5',
      priority: 'high',
    });
    expect(
      switchTrigger(
        { type: 'schedule', cron: '5 4 * * *', timezone: 'UTC' },
        'webhook',
        () => 'new',
      ),
    ).toEqual({
      type: 'webhook',
      secret: 'new',
    });
    expect(switchTrigger(webhook, 'manual', () => 'x')).toEqual({
      type: 'manual',
      priority: 'high',
    });
    expect(switchTrigger({ type: 'schedule', cron: '5 4 * * *' }, 'schedule', () => 'x')).toEqual({
      type: 'schedule',
      cron: '5 4 * * *',
    });
  });

  it('REQ-329: the curl example sends the sample input, quoted safely for the shell', () => {
    const input = { note: "it's here", order_id: 'ord_1' };
    expect(
      curlExample({
        origin: 'https://relay.test',
        workflowId: 'wf_a',
        kind: 'webhook',
        input,
        secret: 'abc',
      }),
    ).toBe(
      [
        "curl -X POST 'https://relay.test/hooks/wf_a' \\",
        "  -H 'content-type: application/json' \\",
        "  -H 'X-Relay-Secret: abc' \\",
        `  -d '{"note":"it'\\''s here","order_id":"ord_1"}'`,
      ].join('\n'),
    );
    expect(
      curlExample({
        origin: 'https://relay.test',
        workflowId: 'wf_a',
        kind: 'webhook',
        input: {},
        secret: null,
      }),
    ).toContain('-H "X-Relay-Secret: $RELAY_SECRET"');
    const manual = curlExample({
      origin: 'https://relay.test',
      workflowId: 'wf a',
      kind: 'manual',
      input: { x: 1 },
      secret: null,
    });
    expect(manual).toContain("'https://relay.test/workflows/wf%20a/trigger'");
    expect(manual).toContain('-H "Authorization: Bearer $RELAY_API_KEY"');
    expect(manual).toContain(`-d '{"input":{"x":1}}'`);
  });

  it('REQ-329: common crons read in words, and anything else is left as a custom schedule', () => {
    expect(cronInWords('0 9 * * 1-5')).toBe('Every weekday at 09:00');
    expect(cronInWords('30 18 * * *')).toBe('Every day at 18:30');
    expect(cronInWords('0 7 * * 1')).toBe('Every Monday at 07:00');
    expect(cronInWords('0 7 * * 7')).toBe('Every Sunday at 07:00');
    expect(cronInWords('0 10 * * 0,6')).toBe('Every Saturday and Sunday at 10:00');
    expect(cronInWords('15 6 1 * *')).toBe('On day 1 of every month at 06:15');
    expect(cronInWords('*/15 * * * *')).toBe('Every 15 minutes');
    // croner restarts the step each hour, so */45 fires at :00 and :45: not an even gap.
    expect(cronInWords('*/45 * * * *')).toBeNull();
    // Day 31 skips the shorter months.
    expect(cronInWords('0 6 31 * *')).toBeNull();
    expect(cronInWords('0 * * * *')).toBe('Every hour, on the hour');
    expect(cronInWords('20 * * * *')).toBe('Every hour at minute 20');
    expect(cronInWords('* * * * *')).toBe('Every minute');
    expect(cronInWords('0 9 * 1 *')).toBeNull();
    expect(cronInWords('0 9-17 * * *')).toBeNull();
    expect(cronInWords('0 9 * *')).toBeNull();
    expect(cronInWords('61 9 * * *')).toBeNull();
  });

  it('REQ-329: the next five fire times are read in the schedule’s zone, as the engine reads them', () => {
    const from = new Date('2026-03-27T12:00:00Z');
    const utc = nextFireTimes('0 9 * * 1-5', 'UTC', from);
    expect(utc.ok && utc.times.map((t) => t.toISOString())).toEqual([
      '2026-03-30T09:00:00.000Z',
      '2026-03-31T09:00:00.000Z',
      '2026-04-01T09:00:00.000Z',
      '2026-04-02T09:00:00.000Z',
      '2026-04-03T09:00:00.000Z',
    ]);
    // London moves to summer time on 29 March, so nine o'clock is 08:00 UTC after it.
    const london = nextFireTimes('0 9 * * *', 'Europe/London', from, 3);
    expect(london.ok && london.times.map((t) => t.toISOString())).toEqual([
      '2026-03-28T09:00:00.000Z',
      '2026-03-29T08:00:00.000Z',
      '2026-03-30T08:00:00.000Z',
    ]);
    expect(fireTimeText(new Date('2026-03-30T08:00:00Z'), 'Europe/London')).toBe(
      'Mon, 30 Mar 2026, 09:00 BST',
    );
  });

  it('REQ-329: a bad cron or zone says which one is wrong', () => {
    const from = new Date('2026-03-27T12:00:00Z');
    expect(nextFireTimes('0 9 * *', 'UTC', from)).toMatchObject({ ok: false, field: 'cron' });
    expect(nextFireTimes('0 25 * * *', 'UTC', from)).toMatchObject({ ok: false, field: 'cron' });
    expect(nextFireTimes('0 9 * * *', 'Mars/Base', from)).toMatchObject({
      ok: false,
      field: 'timezone',
    });
    expect(nextFireTimes('0 9 * * *', ' UTC', from)).toMatchObject({
      ok: false,
      field: 'timezone',
    });
  });

  it('REQ-329: the example input is the usage example, else a stored JSON object, else empty', () => {
    expect(sampleFor({ name: 'One', input: { a: 1 } }, { b: 2 })).toEqual({
      from: 'example',
      name: 'One',
      input: { a: 1 },
    });
    expect(sampleFor(undefined, { b: 2 })).toEqual({ from: 'stored', input: { b: 2 } });
    expect(sampleFor(undefined, [1])).toEqual({ from: 'none', input: {} });
    expect(
      vendorScheme({ type: 'webhook', signature_scheme: 'stripe', signing_secret: 'st' }),
    ).toBe('stripe');
    expect(vendorScheme({ type: 'webhook', signature_scheme: 'stripe' })).toBeNull();
    expect(vendorScheme({ type: 'webhook', signature_scheme: 'standard_webhooks' })).toBeNull();
    expect(vendorScheme({ type: 'webhook' })).toBeNull();
    expect(asInput({ a: 1 })).toEqual({ a: 1 });
    expect(asInput([1])).toBeUndefined();
    expect(asInput('text')).toBeUndefined();
    expect(asInput(null)).toBeUndefined();
  });
});

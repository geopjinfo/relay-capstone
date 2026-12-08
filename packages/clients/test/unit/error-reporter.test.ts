import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  createErrorReporter,
  errorReportingConfig,
  REDACTED_VALUE,
  reportFromLog,
  SENTRY_ENV_SHAPE,
  scrubEvent,
  sentryIssues,
  type ReportFetch,
} from '../../src/telemetry/error-reporter.js';

const DSN = 'https://0123456789abcdef@o1.ingest.sentry.io/42';
const SCHEMA = z.object(SENTRY_ENV_SHAPE);

function stub() {
  const sent: { url: string; items: Record<string, unknown>[] }[] = [];
  const fetch: ReportFetch = (url, init) => {
    const text =
      typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString('utf8');
    sent.push({
      url,
      items: text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => z.record(z.string(), z.unknown()).parse(JSON.parse(l))),
    });
    return Promise.resolve({ status: 200, headers: { get: () => null } });
  };
  return { sent, fetch };
}

function eventsOf(sent: ReturnType<typeof stub>['sent']) {
  return sent.map((s) => s.items[2]).filter((e) => e !== undefined);
}

describe('Sentry error reporting (REQ-474)', () => {
  it('REQ-474: off unless SENTRY_DSN is set; the environment defaults to the profile', () => {
    const empty = SCHEMA.parse({ SENTRY_DSN: '', SENTRY_ENVIRONMENT: '' });
    expect(errorReportingConfig(empty, 'production')).toBeNull();
    expect(sentryIssues(empty)).toEqual([]);
    const on = SCHEMA.parse({ SENTRY_DSN: DSN });
    expect(errorReportingConfig(on, 'production')).toEqual({ dsn: DSN, environment: 'production' });
    const named = SCHEMA.parse({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: 'staging' });
    expect(errorReportingConfig(named, 'production')?.environment).toBe('staging');
  });

  it('REQ-474: a bad DSN stops the boot without quoting it, and the environment needs a DSN', () => {
    for (const bad of [
      'not-a-dsn',
      'ftp://k@host/1',
      'https://host/1',
      'https://k@host/',
      'https://k@host/abc',
      'https://k-ey@host/1',
    ]) {
      const res = SCHEMA.safeParse({ SENTRY_DSN: bad });
      expect(res.success).toBe(false);
      expect(res.error?.issues[0]?.path).toEqual(['SENTRY_DSN']);
      expect(JSON.stringify(res.error?.issues)).not.toContain(bad);
    }
    // The SDK's own parser prints a bad DSN to stderr; ours never calls it on one.
    const printed: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      printed.push(...args);
    });
    SCHEMA.safeParse({ SENTRY_DSN: 'https://k-ey_throwaway@o1.ingest.sentry.io/1' });
    spy.mockRestore();
    expect(JSON.stringify(printed)).not.toContain('ey_throwaway');
    expect(SCHEMA.safeParse({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: 'has space' }).success).toBe(
      false,
    );
    expect(sentryIssues(SCHEMA.parse({ SENTRY_ENVIRONMENT: 'prod' }))).toEqual([
      { path: 'SENTRY_ENVIRONMENT', message: 'is read only with SENTRY_DSN' },
    ]);
  });

  it('REQ-474: an event carries the type, stack, log message and id tags, never the error message', async () => {
    const { sent, fetch } = stub();
    const reporter = createErrorReporter({
      dsn: DSN,
      environment: 'prod',
      service: 'relay-api',
      fetch,
    });
    const err = new TypeError('card 4242424242424242 for alice@example.com');
    reporter.capture(err, {
      message: 'unhandled error',
      fields: {
        run_id: 'run_1',
        step_seq: 3,
        request_id: 'req-9',
        email: 'alice@example.com',
        headers: { authorization: 'Bearer sk-live' },
      },
    });
    expect(await reporter.flush(2_000)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain('https://o1.ingest.sentry.io/api/42/envelope/');
    const raw = JSON.stringify(sent);
    for (const secret of ['4242424242424242', 'alice@example.com', 'sk-live']) {
      expect(raw).not.toContain(secret);
    }
    const event = eventsOf(sent)[0];
    expect(event).toMatchObject({
      message: 'unhandled error',
      environment: 'prod',
      server_name: 'relay-api',
      tags: { service: 'relay-api', run_id: 'run_1', step_seq: '3', request_id: 'req-9' },
      exception: { values: [{ type: 'TypeError', value: REDACTED_VALUE }] },
    });
    expect(event).not.toHaveProperty('request');
    expect(event).not.toHaveProperty('user');
    expect(event).not.toHaveProperty('breadcrumbs');
    expect(raw).toContain('error-reporter.test.ts');
  });

  it('REQ-474: scrubEvent rebuilds from an allowlist, dropping request, user, extra and frame vars', () => {
    const out = scrubEvent({
      type: undefined,
      event_id: 'e1',
      message: 'claim failed',
      request: { url: 'https://x/?token=1', headers: { cookie: 'c' } },
      user: { email: 'a@b.c', ip_address: '1.2.3.4' },
      extra: { body: 'secret' },
      breadcrumbs: [{ message: 'secret' }],
      tags: { run_id: 'r', password: 'p' },
      contexts: { runtime: { name: 'node', version: 'v22' }, app: { secret: 'x' } },
      exception: {
        values: [
          {
            type: 'Error',
            value: 'secret',
            stacktrace: {
              frames: [{ filename: 'a.js', lineno: 1, vars: { token: 'x' }, context_line: 'x' }],
            },
          },
        ],
      },
    });
    expect(out).toEqual({
      type: undefined,
      event_id: 'e1',
      message: 'claim failed',
      tags: { run_id: 'r' },
      contexts: { runtime: { name: 'node', version: 'v22' } },
      exception: {
        values: [
          {
            type: 'Error',
            value: REDACTED_VALUE,
            stacktrace: { frames: [{ filename: 'a.js', lineno: 1 }] },
          },
        ],
      },
    });
  });

  it('REQ-474: at most 30 events a minute leave a process, so an outage does not spend the quota', async () => {
    const { sent, fetch } = stub();
    let clock = 0;
    const reporter = createErrorReporter({
      dsn: DSN,
      environment: 'prod',
      service: 'relay-worker',
      fetch,
      now: () => clock,
    });
    for (let i = 0; i < 40; i += 1)
      reporter.capture(new Error('x'), { message: 'claim failed', fields: {} });
    await reporter.flush(2_000);
    expect(eventsOf(sent)).toHaveLength(30);
    clock = 60_000;
    reporter.capture(new Error('x'), { message: 'claim failed', fields: {} });
    await reporter.flush(2_000);
    expect(eventsOf(sent)).toHaveLength(31);
  });

  it('REQ-474: a failed send never throws into the caller', async () => {
    const reporter = createErrorReporter({
      dsn: DSN,
      environment: 'prod',
      service: 'relay-api',
      fetch: () => Promise.reject(new Error('network down')),
    });
    expect(() => {
      reporter.capture(new Error('x'), { message: 'unhandled error', fields: {} });
    }).not.toThrow();
    await expect(reporter.flush(2_000)).resolves.toBe(true);
  });

  it('REQ-474: flush gives up after its timeout when the endpoint hangs', async () => {
    const reporter = createErrorReporter({
      dsn: DSN,
      environment: 'prod',
      service: 'relay-api',
      fetch: () => new Promise(() => undefined),
    });
    reporter.capture(new Error('x'), { message: 'unhandled error', fields: {} });
    const started = Date.now();
    await expect(reporter.flush(200)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('REQ-474: message lines that look like stack frames never become frames', async () => {
    const { sent, fetch } = stub();
    const reporter = createErrorReporter({
      dsn: DSN,
      environment: 'prod',
      service: 'relay-api',
      fetch,
    });
    reporter.capture(
      new Error(
        'invalid row\n rejected at column email\n token sk_live_123 at /secret/path:1:2\n    at evil (/secret/sk_live_9:1:2)',
      ),
      { message: 'unhandled error', fields: {} },
    );
    await reporter.flush(2_000);
    const raw = JSON.stringify(sent);
    for (const leak of ['column email', '/secret/path', 'sk_live_123', 'sk_live_9', 'evil'])
      expect(raw).not.toContain(leak);
    expect(raw).toContain('error-reporter.test.ts');
  });

  it('REQ-474: a log line whose message is the error message reports the error type instead', () => {
    const err = new RangeError('row 42 holds alice@example.com');
    expect(reportFromLog([{ err }, err.message], 50, {})?.report.message).toBe('RangeError');
    expect(reportFromLog([{ err }, 'claim failed'], 60, {})?.report.message).toBe('claim failed');
    expect(reportFromLog([{ err }, 'retrying'], 40, {})).toBeNull();
  });
});

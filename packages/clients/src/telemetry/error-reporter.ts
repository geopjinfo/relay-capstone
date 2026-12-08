import {
  createStackParser,
  createTransport,
  Scope,
  type ErrorEvent,
  type Exception,
  type StackFrame,
} from '@sentry/core';
import { nodeStackLineParser, ServerRuntimeClient } from '@sentry/core/server';
import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';

/**
 * Error reporting to Sentry for the api and worker (REQ-474 part two, D-1771, D-1772). Off unless
 * SENTRY_DSN is set. Built on @sentry/core's server client rather than @sentry/node: no
 * auto-instrumentation, no global hub, no OTel provider, and only the events we capture.
 * An event carries the error's type and stack and a few ids; never its message, the request,
 * a user, breadcrumbs or local variables, because any of those can quote a payload or a secret.
 */

/**
 * The SDK's DSN pattern, with the project id held to digits as its makeDsn requires: one it
 * refuses there leaves a client that silently sends nothing.
 */
const DSN = /^https?:\/\/\w+(?::\w*)?@(?:\[[:.%\w]+\]|[\w.-]+)(?::\d+)?\/(?:[\w.-]+\/)*\d+$/;

/** Sentry's own rule for an environment name, kept short. */
const ENVIRONMENT = /^[A-Za-z0-9_.-]{1,64}$/;

const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

export const SENTRY_ENV_SHAPE = {
  // The project's DSN. Its public key lets anyone post events to the project, so it is treated
  // like a secret: never logged, never quoted in an error.
  SENTRY_DSN: unsetIfEmpty(
    z.string().transform((raw, ctx) => {
      const value = raw.trim();
      // Checked here, not by the SDK's dsnFromString, which prints a bad DSN to stderr whole.
      if (DSN.test(value)) return value;
      ctx.issues.push({
        code: 'custom',
        input: '[redacted]',
        message: 'must be a Sentry DSN: https://<key>@<host>/<numeric project id>',
      });
      return z.NEVER;
    }),
  ),
  SENTRY_ENVIRONMENT: unsetIfEmpty(
    z.string().regex(ENVIRONMENT, 'must be 1 to 64 letters, digits, _ . or -'),
  ),
};

export interface SentryEnv {
  readonly SENTRY_DSN?: string | undefined;
  readonly SENTRY_ENVIRONMENT?: string | undefined;
}

export interface ErrorReportingConfig {
  /** Holds the project key: never log it. */
  readonly dsn: string;
  readonly environment: string;
}

export function sentryIssues(env: SentryEnv): { path: string; message: string }[] {
  return env.SENTRY_DSN === undefined && env.SENTRY_ENVIRONMENT !== undefined
    ? [{ path: 'SENTRY_ENVIRONMENT', message: 'is read only with SENTRY_DSN' }]
    : [];
}

/** Null when SENTRY_DSN is unset; the environment defaults to the profile. */
export function errorReportingConfig(env: SentryEnv, profile: string): ErrorReportingConfig | null {
  if (env.SENTRY_DSN === undefined) return null;
  return { dsn: env.SENTRY_DSN, environment: env.SENTRY_ENVIRONMENT ?? profile };
}

/** The log fields an event may carry as tags: ids and codes, never values. */
export const REPORTED_TAGS = [
  'service',
  'component',
  'worker_id',
  'request_id',
  'run_id',
  'step_seq',
  'trace_id',
  'error_code',
] as const;

export interface ErrorReport {
  /** The log line's message: a constant string in our code, never interpolated data. */
  readonly message: string;
  /** Any fields; only REPORTED_TAGS with string or number values are kept. */
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface ErrorReporter {
  capture(err: Error, report: ErrorReport): void;
  /** Sends what is queued, within the timeout; never rejects. */
  flush(timeoutMs: number): Promise<boolean>;
}

export const REDACTED_VALUE = '[Redacted]';

/** At most this many events a minute per process, so an outage doesn't spend the quota. */
const EVENTS_PER_MINUTE = 30;
const SEND_TIMEOUT_MS = 5_000;

/** The slice of fetch the transport uses; undici's by default. */
export type ReportFetch = (
  url: string,
  init: {
    method: 'POST';
    body: string | Uint8Array;
    headers: Record<string, string>;
    signal: AbortSignal;
  },
) => Promise<{ readonly status: number; readonly headers: { get(name: string): string | null } }>;

export interface ErrorReporterOptions extends ErrorReportingConfig {
  readonly service: string;
  readonly release?: string;
  /** Tests send to a stub; the default is the global fetch. */
  readonly fetch?: ReportFetch;
  /** Tests move the clock for the rate limit. */
  readonly now?: () => number;
}

function keepFrame(frame: StackFrame): StackFrame {
  const out: StackFrame = {};
  if (frame.filename !== undefined) out.filename = frame.filename;
  if (frame.module !== undefined) out.module = frame.module;
  if (frame.function !== undefined) out.function = frame.function;
  if (frame.lineno !== undefined) out.lineno = frame.lineno;
  if (frame.colno !== undefined) out.colno = frame.colno;
  if (frame.in_app !== undefined) out.in_app = frame.in_app;
  return out;
}

function keepException(ex: Exception): Exception {
  const out: Exception = { type: ex.type ?? 'Error', value: REDACTED_VALUE };
  if (ex.mechanism !== undefined) {
    const { type, handled } = ex.mechanism;
    out.mechanism = handled === undefined ? { type } : { type, handled };
  }
  const frames = ex.stacktrace?.frames;
  if (frames !== undefined) out.stacktrace = { frames: frames.map(keepFrame) };
  return out;
}

/**
 * The last word before an event leaves the process: rebuilds it from an allowlist, so a field a
 * later SDK version adds is dropped rather than sent.
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const tags: Record<string, string> = {};
  for (const key of REPORTED_TAGS) {
    const value = event.tags?.[key];
    if (typeof value === 'string' || typeof value === 'number') tags[key] = String(value);
  }
  const out: ErrorEvent = { type: undefined, tags };
  for (const key of [
    'event_id',
    'timestamp',
    'level',
    'platform',
    'environment',
    'release',
    'server_name',
    'sdk',
  ] as const) {
    if (event[key] !== undefined) Object.assign(out, { [key]: event[key] });
  }
  if (typeof event.message === 'string') out.message = event.message;
  const values = event.exception?.values;
  if (values !== undefined) out.exception = { values: values.map(keepException) };
  const runtime = event.contexts?.runtime;
  if (runtime !== undefined) {
    out.contexts = { runtime: { name: runtime.name, version: runtime.version } };
  }
  return out;
}

/**
 * A copy carrying only the type and the `at` lines: the stack parser reads the message lines of
 * `err.stack` too, and a multi-line message with " at " in it would turn into frames.
 */
function stackOnly(err: Error): Error {
  const safe = new Error(REDACTED_VALUE);
  safe.name = err.name;
  // Skip the header (`Name: message`, as many lines as the message has) before looking for frames:
  // a message line of its own can read like "    at fn (/path:1:2)".
  const stack = err.stack ?? '';
  const head = err.message === '' ? err.name : `${err.name}: ${err.message}`;
  const body = stack.startsWith(head)
    ? stack.slice(head.length)
    : stack.split('\n').slice(head.split('\n').length).join('\n');
  const frames = body.split('\n').filter((line) => /^\s+at /.test(line));
  safe.stack = [`${err.name}: ${REDACTED_VALUE}`, ...frames].join('\n');
  return safe;
}

export function createErrorReporter(options: ErrorReporterOptions): ErrorReporter {
  const send: ReportFetch = options.fetch ?? ((url, init) => undiciFetch(url, init));
  const now = options.now ?? Date.now;
  const client = new ServerRuntimeClient({
    dsn: options.dsn,
    environment: options.environment,
    ...(options.release === undefined ? {} : { release: options.release }),
    // The host name is not an operator's choice to share; the service names the process.
    serverName: options.service,
    platform: 'node',
    runtime: { name: 'node', version: process.version },
    sendDefaultPii: false,
    integrations: [],
    maxBreadcrumbs: 0,
    stackParser: createStackParser(nodeStackLineParser()),
    beforeSend: scrubEvent,
    transport: (transportOptions) =>
      createTransport(transportOptions, async (request) => {
        const res = await send(transportOptions.url, {
          method: 'POST',
          body: request.body,
          headers: { 'content-type': 'application/x-sentry-envelope' },
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        return {
          statusCode: res.status,
          headers: {
            'retry-after': res.headers.get('retry-after'),
            'x-sentry-rate-limits': res.headers.get('x-sentry-rate-limits'),
          },
        };
      }),
  });
  client.init();
  let windowStart = now();
  let sentInWindow = 0;
  return {
    capture(err, report) {
      const at = now();
      if (at - windowStart >= 60_000) {
        windowStart = at;
        sentInWindow = 0;
      }
      if (sentInWindow >= EVENTS_PER_MINUTE) return;
      sentInWindow += 1;
      const scope = new Scope();
      scope.setTag('service', options.service);
      for (const key of REPORTED_TAGS) {
        const value = report.fields[key];
        if (typeof value === 'string' || typeof value === 'number') scope.setTag(key, value);
      }
      // The log message names what failed, where the error's own message is redacted.
      scope.addEventProcessor((event) => ({ ...event, message: report.message }));
      client.captureException(
        stackOnly(err),
        { mechanism: { type: 'logger', handled: true } },
        scope,
      );
    },
    flush: (timeoutMs) => Promise.resolve(client.flush(timeoutMs)).catch(() => false),
  };
}

/** pino's error level; fatal is 60. */
const ERROR_LEVEL = 50;

/**
 * What a pino `log.error({ err }, 'msg')` call reports: the `err` (an Error), the message string
 * and the merged fields. Null below error level or with no Error to report, so a plain
 * `log.error('msg')` stays a log line only.
 */
export function reportFromLog(
  args: readonly unknown[],
  level: number,
  context: Readonly<Record<string, unknown>>,
): { readonly err: Error; readonly report: ErrorReport } | null {
  if (level < ERROR_LEVEL) return null;
  const [first, second] = args;
  let err: unknown;
  let fields: Record<string, unknown> = {};
  if (first instanceof Error) {
    err = first;
  } else if (typeof first === 'object' && first !== null) {
    fields = Object.fromEntries(Object.entries(first));
    err = fields['err'];
  }
  if (!(err instanceof Error)) return null;
  return {
    err,
    report: {
      // Fastify's own fallback error log uses the error's message as the line's: never send that.
      message: typeof second === 'string' && second !== err.message ? second : err.name,
      fields: { ...context, ...fields },
    },
  };
}

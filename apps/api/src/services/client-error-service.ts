import type { ClientErrorReport } from '@relay/contract';

/** The port to Sentry; the clients package's ErrorReporter is one. */
export interface ErrorSink {
  capture(
    err: Error,
    report: { readonly message: string; readonly fields: Readonly<Record<string, unknown>> },
  ): void;
}

/** The log message each source gets in Sentry, matching the console's own console.error lines. */
const MESSAGES: Record<ClientErrorReport['source'], string> = {
  page: 'console page failed to render',
  section: 'console section failed to render',
  rejection: 'unhandled promise rejection in the console',
};

/** A V8 stack line; anything else the console sent is dropped rather than parsed. */
const FRAME = /^ {4}at [^\n]{1,493}$/;

/**
 * Console reports get their own budget per api process inside the reporter's 30 a minute, so a
 * member posting in a loop still leaves the api 20 a minute for its own errors.
 */
export const CLIENT_ERRORS_PER_MINUTE = 10;
const WINDOW_MS = 60_000;

export interface ClientErrorServiceOptions {
  readonly perMinute?: number;
  readonly now?: () => number;
}

export interface ClientErrorService {
  /** Forwards one console error to Sentry; does nothing with error reporting off. */
  report(report: ClientErrorReport, requestId: string): void;
}

/**
 * Console errors reach Sentry through the api (REQ-474 part three, D-1773): the browser keeps
 * `connect-src 'self'`, never sees the DSN, and the api's scrubbing and rate limit apply.
 */
export function createClientErrorService(
  reporter: ErrorSink | null,
  options: ClientErrorServiceOptions = {},
): ClientErrorService {
  const perMinute = options.perMinute ?? CLIENT_ERRORS_PER_MINUTE;
  const now = options.now ?? Date.now;
  let windowStart = Number.NEGATIVE_INFINITY;
  let sent = 0;
  return {
    report(report, requestId) {
      if (reporter === null) return;
      const at = now();
      if (at - windowStart >= WINDOW_MS) {
        windowStart = at;
        sent = 0;
      }
      if (sent >= perMinute) return;
      sent += 1;
      const err = new Error('[Redacted]');
      err.name = report.name;
      const frames = report.frames.filter((line) => FRAME.test(line));
      err.stack = [`${report.name}: [Redacted]`, ...frames].join('\n');
      reporter.capture(err, {
        message: MESSAGES[report.source],
        fields: { service: 'relay-console', component: report.source, request_id: requestId },
      });
    },
  };
}

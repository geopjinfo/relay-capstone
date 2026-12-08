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
const FRAME = /^ {4}at [^\n]{1,490}$/;

export interface ClientErrorService {
  /** Forwards one console error to Sentry; does nothing with error reporting off. */
  report(report: ClientErrorReport, requestId: string): void;
}

/**
 * Console errors reach Sentry through the api (REQ-474 part three, D-1773): the browser keeps
 * `connect-src 'self'`, never sees the DSN, and the api's scrubbing and rate limit apply.
 */
export function createClientErrorService(reporter: ErrorSink | null): ClientErrorService {
  return {
    report(report, requestId) {
      if (reporter === null) return;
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

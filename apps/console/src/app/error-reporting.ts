import type { ClientErrorReport } from '@relay/contract';

type Source = ClientErrorReport['source'];
type Report = (source: Source, error: unknown) => void;

/** At most this many reports leave one page load, and each distinct error only once. */
const MAX_REPORTS = 10;
const MAX_FRAMES = 50;
/** The contract's and the api's limit for one stack line. */
const MAX_LINE = 500;
const SEND_TIMEOUT_MS = 5_000;

let current: Report = () => undefined;

/** The boundaries and the rejection handler call this; a no-op until main.tsx installs a sender. */
export function reportConsoleError(source: Source, error: unknown): void {
  try {
    current(source, error);
  } catch {
    // Reporting is best effort: it must never turn one error into two.
  }
}

/** Chrome's "    at fn (url:1:2)" as is; Firefox and Safari's "fn@url:1:2" rewritten to it. */
function frameLine(line: string): string | null {
  if (/^ {4}at \S/.test(line)) return line.slice(0, MAX_LINE);
  // Safari names top-level code "global code"; Firefox writes eval frames as "url line 2 > eval".
  const at = /^([^@]*)@(.+:\d+:\d+)$/.exec(line.trim());
  if (at === null) return null;
  const [, fn = '', where = ''] = at;
  return (fn === '' ? `    at ${where}` : `    at ${fn} (${where})`).slice(0, MAX_LINE);
}

/**
 * Type and stack lines only (REQ-474 part three): the message can quote a payload or a value a
 * person typed, so it never leaves the browser. Null for a throw that isn't an Error.
 */
export function toClientErrorReport(source: Source, error: unknown): ClientErrorReport | null {
  if (!(error instanceof Error)) return null;
  const name = /^[A-Za-z_$][\w$.]{0,99}$/.test(error.name) ? error.name : 'Error';
  const frames: string[] = [];
  // Chrome's stack starts with "Name: message", and a message line can read like a frame.
  const stack = error.stack ?? '';
  const head = error.message === '' ? error.name : `${error.name}: ${error.message}`;
  // A V8 header whose message changed after the stack was taken: skip as many lines as the
  // message has. Firefox and Safari stacks carry no header, so they are read whole.
  const v8Header = stack.startsWith(`${error.name}:`) || stack.split('\n')[0] === error.name;
  const body = stack.startsWith(head)
    ? stack.slice(head.length)
    : v8Header
      ? stack.split('\n').slice(head.split('\n').length).join('\n')
      : stack;
  for (const line of body.split('\n')) {
    const frame = frameLine(line);
    if (frame !== null) frames.push(frame);
    if (frames.length === MAX_FRAMES) break;
  }
  return { source, name, frames };
}

/**
 * Sends console errors to the api's `/ops/client-errors`, which passes them to Sentry when the
 * deployment turned it on (D-1773). Same origin, so the CSP keeps `connect-src 'self'`; a
 * plain fetch, so a 401 or a graded api's 404 never touches the session.
 */
export function installErrorReporting(fetchFn: typeof fetch): () => void {
  const seen = new Set<string>();
  current = (source, error) => {
    const report = toClientErrorReport(source, error);
    if (report === null || seen.size >= MAX_REPORTS) return;
    const key = `${report.name}\n${report.frames[0] ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    void fetchFn('/ops/client-errors', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-relay-csrf': '1' },
      body: JSON.stringify(report),
      keepalive: true,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    }).catch(() => undefined);
  };
  return () => {
    current = () => undefined;
  };
}

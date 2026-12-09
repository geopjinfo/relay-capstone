// REQ-490: the arithmetic of `pnpm drill:demo-kill`, kept apart so it can be tested without a stack.

/** What to do after one Kill worker press, from the controller's status and error code. */
export function pressOutcome(status, code) {
  if (status === 202) return 'killed';
  // No worker holds the run between steps, and the gate allows one kill per 30 s.
  if (status === 409 && code === 'not_leased') return 'retry';
  if (status === 429) return 'retry';
  return 'fail';
}

/** Seconds to wait before pressing again: the gate's Retry-After, else a short poll. */
export function waitAfter(status, retryAfter) {
  const n = Number(retryAfter);
  if (status === 429 && Number.isFinite(n) && n > 0) return Math.min(n, 60);
  return 1;
}

/** The ledger counts stats report; the controller caches them for up to 5 s. */
const COUNTS = ['executed', 'replayed', 'duplicates'];

/** True when two stats reads, at least the cache age apart, show the same ledger counts. */
export function settled(previous, current) {
  if (previous === null || current === null) return false;
  return COUNTS.every((k) => typeof current[k] === 'number' && previous[k] === current[k]);
}

/**
 * Pass when the run succeeded after every kill the drill asked for, and the mock world's ledger
 * gained no duplicate side effect while it ran: the visitor's view of kill-and-resume.
 */
export function verdict({ status, kills, wanted, before, after, fresh = false, steady = true }) {
  const reasons = [];
  // Counts still moving when the drill stopped reading can hide a late duplicate (D-1922).
  if (!steady) reasons.push('ledger counts from /chaos/demo/stats never settled');
  if (status !== 'succeeded') reasons.push(`run ended ${String(status)}`);
  if (kills < wanted) reasons.push(`${String(kills)} of ${String(wanted)} kills landed`);
  const count = (s) => (s !== null && typeof s?.duplicates === 'number' ? s.duplicates : null);
  const from = count(before);
  const to = count(after);
  if (from === null || to === null) reasons.push('no duplicate count from /chaos/demo/stats');
  else if (to !== from) reasons.push(`${String(to - from)} duplicate side effects`);
  // On a stack the drill started itself, the counter must read 0, not just stay put.
  else if (fresh && to !== 0) reasons.push(`${String(to)} duplicate side effects on a fresh stack`);
  return { pass: reasons.length === 0, reasons };
}

/**
 * A path on the edge, keeping any path prefix the edge address has: `new URL('/x', base)` would
 * drop it, so a drill against https://host/trial would call https://host/x (D-1922).
 */
export function edgeUrl(edge, path) {
  const base = new URL(edge);
  if (!base.pathname.endsWith('/')) base.pathname = `${base.pathname}/`;
  return new URL(path.replace(/^\/+/, ''), base);
}

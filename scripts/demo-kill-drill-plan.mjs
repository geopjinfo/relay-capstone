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

/**
 * Pass when the run succeeded after every kill the drill asked for, and the mock world's ledger
 * gained no duplicate side effect while it ran: the visitor's view of kill-and-resume.
 */
export function verdict({ status, kills, wanted, before, after }) {
  const reasons = [];
  if (status !== 'succeeded') reasons.push(`run ended ${String(status)}`);
  if (kills < wanted) reasons.push(`${String(kills)} of ${String(wanted)} kills landed`);
  const count = (s) => (s !== null && typeof s?.duplicates === 'number' ? s.duplicates : null);
  const from = count(before);
  const to = count(after);
  if (from === null || to === null) reasons.push('no duplicate count from /chaos/demo/stats');
  else if (to !== from) reasons.push(`${String(to - from)} duplicate side effects`);
  return { pass: reasons.length === 0, reasons };
}

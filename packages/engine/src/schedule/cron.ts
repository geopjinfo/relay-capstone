import { Cron } from 'croner';

/**
 * Schedule times (REQ-233, D-325). A cron is five fields read as wall-clock time in an IANA
 * zone, through croner, with Vixie day matching (day of month OR day of week when both are set).
 * Across DST, a fixed time (single minute and hour, e.g. `30 2 * * *`) inside a spring-forward
 * gap fires once at the first valid instant after it (03:00 for a 02:00 to 03:00 gap), and one
 * inside a fall-back repeat fires once, at its first occurrence. Wildcard and step times follow
 * real elapsed time, so `*\/30 * * * *` fires every 30 minutes straight through both changes.
 */

const FIVE_FIELDS = /^\S+(\s+\S+){4}$/;

export type CronProblem =
  | { readonly field: 'cron'; readonly message: string }
  | { readonly field: 'timezone'; readonly message: string };

/** True when `zone` is an IANA zone this runtime knows (UTC included). */
export function isTimeZone(zone: string): boolean {
  if (zone.trim() === '' || zone !== zone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** The zone's canonical IANA name as this runtime resolves it (`america/new_york` to `America/New_York`). */
export function canonicalTimeZone(zone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
}

function compile(cron: string, timeZone: string): Cron {
  return new Cron(cron.trim(), { timezone: timeZone, paused: true, mode: '5-part' });
}

/** Null when the pair is usable; otherwise which one is wrong and why. */
export function checkCron(cron: string, timeZone: string): CronProblem | null {
  if (!FIVE_FIELDS.test(cron.trim())) {
    return { field: 'cron', message: `cron must be five fields, got "${cron}"` };
  }
  if (!isTimeZone(timeZone)) {
    return { field: 'timezone', message: `"${timeZone}" is not an IANA time zone` };
  }
  try {
    compile(cron, timeZone);
    return null;
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/^CronPattern:\s*/, '') : String(err);
    return { field: 'cron', message: `cron "${cron}" is not valid: ${why}` };
  }
}

/**
 * The first occurrence strictly after `after`, or null when the cron has none left. Throws on a
 * pair checkCron refuses; publish validation runs first, so a stored schedule never does.
 */
export function nextFireAfter(cron: string, timeZone: string, after: Date): Date | null {
  return compile(cron, timeZone).nextRun(after);
}

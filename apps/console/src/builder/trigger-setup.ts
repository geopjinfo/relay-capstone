import { Cron } from 'croner';
import type { WorkflowDefinition } from '@relay/contract';

type Trigger = WorkflowDefinition['trigger'];

/** The trigger types the setup offers; any other type is shown as it is and left alone. */
export const TRIGGER_KINDS = ['webhook', 'schedule', 'manual'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export function isTriggerKind(type: string): type is TriggerKind {
  return type === 'webhook' || type === 'schedule' || type === 'manual';
}

/** A weekday at nine, so a new schedule has a cron that reads well and fires somewhere sensible. */
export const DEFAULT_CRON = '0 9 * * 1-5';

const SECRET_BYTES = 32;

/** A webhook secret: 32 random bytes, base64url, so it pastes into a header without quoting. */
export function newSecret(
  bytes: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): string {
  let raw = '';
  for (const b of bytes(SECRET_BYTES)) raw += String.fromCharCode(b);
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * The trigger after switching to `kind`. Keys only one type takes are dropped (the engine refuses
 * them on another type); priority applies to any type, so it stays. A webhook gets a fresh secret,
 * a schedule keeps its cron or gets the default.
 */
export function switchTrigger(trigger: Trigger, kind: TriggerKind, secret: () => string): Trigger {
  const keep = trigger.priority === undefined ? {} : { priority: trigger.priority };
  if (kind === 'webhook') return { type: 'webhook', secret: secret(), ...keep };
  if (kind === 'schedule') return { type: 'schedule', cron: trigger.cron ?? DEFAULT_CRON, ...keep };
  return { type: 'manual', ...keep };
}

/** A string in single quotes for a POSIX shell. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * A curl command that starts the workflow. A webhook posts the input as the whole body with the
 * secret header; a manual trigger wraps it in `input` and needs an API key. A secret that isn't
 * on screen is an environment variable, so the command never carries a placeholder as a value.
 */
export function curlExample(options: {
  origin: string;
  workflowId: string;
  kind: 'webhook' | 'manual';
  input: Readonly<Record<string, unknown>>;
  secret: string | null;
}): string {
  const id = encodeURIComponent(options.workflowId);
  const json = 'content-type: application/json';
  if (options.kind === 'webhook') {
    const secret = options.secret ?? '$RELAY_SECRET';
    return [
      `curl -X POST ${shellQuote(`${options.origin}/hooks/${id}`)} \\`,
      `  -H ${shellQuote(json)} \\`,
      // The variable form needs double quotes so the shell expands it.
      `  -H ${options.secret === null ? `"X-Relay-Secret: ${secret}"` : shellQuote(`X-Relay-Secret: ${secret}`)} \\`,
      `  -d ${shellQuote(JSON.stringify(options.input))}`,
    ].join('\n');
  }
  return [
    `curl -X POST ${shellQuote(`${options.origin}/workflows/${id}/trigger`)} \\`,
    `  -H ${shellQuote(json)} \\`,
    '  -H "Authorization: Bearer $RELAY_API_KEY" \\',
    `  -d ${shellQuote(JSON.stringify({ input: options.input }))}`,
  ].join('\n');
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const NUMBER = /^\d{1,2}$/;

function clock(minute: string, hour: string): string | null {
  if (!NUMBER.test(minute) || !NUMBER.test(hour)) return null;
  const m = Number(minute);
  const h = Number(hour);
  if (m > 59 || h > 23) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function dayName(field: string): string | null {
  if (!/^[0-7]$/.test(field)) return null;
  return DAYS[Number(field) % 7] ?? null;
}

/**
 * Common crons in words ("Every weekday at 09:00"), or null when the pattern isn't one of them,
 * so the page never guesses at a cron it can't read. Times are in the schedule's zone.
 */
export function cronInWords(cron: string): string | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute = '', hour = '', dom = '', month = '', dow = ''] = parts;
  if (month !== '*') return null;
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (step !== null && hour === '*' && dom === '*' && dow === '*') {
    const n = Number(step[1]);
    // croner restarts a step each hour, so only a divisor of 60 keeps an even gap.
    if (n === 0 || 60 % n !== 0) return null;
    return n === 1 ? 'Every minute' : `Every ${String(n)} minutes`;
  }
  if (minute === '*' && hour === '*' && dom === '*' && dow === '*') return 'Every minute';
  if (NUMBER.test(minute) && Number(minute) < 60 && hour === '*' && dom === '*' && dow === '*') {
    return Number(minute) === 0 ? 'Every hour, on the hour' : `Every hour at minute ${minute}`;
  }
  const at = clock(minute, hour);
  if (at === null) return null;
  if (dom === '*' && dow === '*') return `Every day at ${at}`;
  if (dom === '*' && dow === '1-5') return `Every weekday at ${at}`;
  if (dom === '*' && (dow === '0,6' || dow === '6,0')) return `Every Saturday and Sunday at ${at}`;
  const day = dom === '*' ? dayName(dow) : null;
  if (day !== null) return `Every ${day} at ${at}`;
  // Days 29 to 31 skip the months without them, so only 1 to 28 is "every month".
  if (dow === '*' && /^\d{1,2}$/.test(dom) && Number(dom) >= 1 && Number(dom) <= 28) {
    return `On day ${dom} of every month at ${at}`;
  }
  return null;
}

export type FireTimes =
  | { readonly ok: true; readonly times: readonly Date[] }
  | { readonly ok: false; readonly field: 'cron' | 'timezone'; readonly message: string };

/** True when this browser knows `zone` as an IANA zone. */
export function isTimeZone(zone: string): boolean {
  if (zone.trim() === '' || zone !== zone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The next `count` fire times after `from`, read the way the engine reads a schedule (croner,
 * five fields, wall-clock time in the zone), or which field is wrong.
 */
export function nextFireTimes(cron: string, zone: string, from: Date, count = 5): FireTimes {
  if (!/^\S+(\s+\S+){4}$/.test(cron.trim())) {
    return {
      ok: false,
      field: 'cron',
      message: 'A cron has five fields: minute hour day month weekday.',
    };
  }
  if (!isTimeZone(zone)) {
    return {
      ok: false,
      field: 'timezone',
      message: `"${zone}" is not a time zone this browser knows.`,
    };
  }
  try {
    const job = new Cron(cron.trim(), { timezone: zone, paused: true, mode: '5-part' });
    return { ok: true, times: job.nextRuns(count, from) };
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/^CronPattern:\s*/, '') : String(err);
    return { ok: false, field: 'cron', message: `This cron isn't valid: ${why}` };
  }
}

/** A fire time as the zone's wall clock, with the zone named so it can't be read as local. */
export function fireTimeText(time: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).format(time);
}

/** A sample usable as a trigger body: a JSON object, or nothing. */
export function asInput(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = v;
  return out;
}

/** Where the example input comes from: the usage example, the stored trigger sample, or neither. */
export type ExampleInput =
  | {
      readonly from: 'example';
      readonly name: string;
      readonly input: Readonly<Record<string, unknown>>;
    }
  | { readonly from: 'stored'; readonly input: Readonly<Record<string, unknown>> }
  | { readonly from: 'none'; readonly input: Readonly<Record<string, unknown>> };

export function sampleFor(
  example: { readonly name: string; readonly input: Readonly<Record<string, unknown>> } | undefined,
  stored: unknown,
): ExampleInput {
  if (example !== undefined) return { from: 'example', name: example.name, input: example.input };
  const input = asInput(stored);
  return input === undefined ? { from: 'none', input: {} } : { from: 'stored', input };
}

/** A vendor's own signature is the credential, so such a webhook takes no X-Relay-Secret. */
export function vendorScheme(trigger: Trigger): string | null {
  const scheme = trigger.signature_scheme;
  // The api checks a vendor's signature only when a signing secret is named.
  if (trigger.signing_secret === undefined) return null;
  return scheme === undefined || scheme === 'standard_webhooks' ? null : scheme;
}

import type { OperatorOverride } from '@relay/contract';

// The operator's limits override editor (REQ-780): the contract's keys and ranges as plain
// TypeScript, since the console can't run the Zod schema; a unit test holds the two together.

export type LimitKey = keyof OperatorOverride;

interface LimitSpec {
  readonly key: LimitKey;
  readonly label: string;
  readonly min: number;
  readonly max: number;
}

const COUNT = { min: 0, max: Number.MAX_SAFE_INTEGER } as const;

export const LIMIT_SPECS: readonly LimitSpec[] = [
  { key: 'runs_per_month', label: 'Runs a month', ...COUNT },
  { key: 'steps_per_month', label: 'Steps a month', ...COUNT },
  { key: 'ai_spend_micros_per_month', label: 'AI spend a month (micro-dollars)', ...COUNT },
  { key: 'members', label: 'Members', ...COUNT },
  { key: 'workspaces', label: 'Workspaces', ...COUNT },
  { key: 'workflows', label: 'Workflows', ...COUNT },
  { key: 'storage_bytes', label: 'Storage (bytes)', ...COUNT },
  { key: 'retention_days', label: 'Run retention (days)', min: 1, max: 3650 },
  { key: 'running_jobs', label: 'Running jobs', ...COUNT },
  { key: 'queued_jobs', label: 'Queued jobs', ...COUNT },
  // Null here means the install's default (RELAY_RATE_ORG), not unlimited (REQ-756).
  { key: 'requests_per_window', label: 'Requests a window', min: 1, max: 1_000_000 },
  {
    key: 'api_key_requests_per_window',
    label: 'API key requests a window',
    min: 1,
    max: 1_000_000,
  },
];

/** Each key keeps the plan's limit, has no limit, or is set to a number typed as text. */
export type LimitMode = 'plan' | 'none' | 'set';
export interface LimitDraft {
  readonly mode: LimitMode;
  readonly value: string;
}
/** A key left out keeps the plan's limit. */
export type LimitsDraft = Readonly<Partial<Record<LimitKey, LimitDraft>>>;

const PLAN: LimitDraft = { mode: 'plan', value: '' };

export function draftOf(draft: LimitsDraft, key: LimitKey): LimitDraft {
  return draft[key] ?? PLAN;
}

/** The editor's starting point: the override the org has now. */
export function draftFrom(override: Readonly<Record<string, number | null>> | null): LimitsDraft {
  const out: Partial<Record<LimitKey, LimitDraft>> = {};
  for (const { key } of LIMIT_SPECS) {
    const value = override !== null && Object.hasOwn(override, key) ? override[key] : undefined;
    if (value === null) out[key] = { mode: 'none', value: '' };
    else if (value !== undefined) out[key] = { mode: 'set', value: String(value) };
  }
  return out;
}

function problem(spec: LimitSpec, text: string): string | null {
  const trimmed = text.trim();
  const range =
    spec.max === Number.MAX_SAFE_INTEGER
      ? `a whole number from ${spec.min.toLocaleString('en-US')}`
      : `a whole number from ${spec.min.toLocaleString('en-US')} to ${spec.max.toLocaleString('en-US')}`;
  if (!/^[0-9]+$/.test(trimmed)) return `Enter ${range}.`;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < spec.min || n > spec.max) return `Enter ${range}.`;
  return null;
}

export type LimitsParse =
  | { ok: true; limits: OperatorOverride | null }
  | { ok: false; errors: Partial<Record<LimitKey, string>> };

/** The body for `PUT /operator/orgs/{orgId}/limits`, or each field's problem. No keys clears it. */
export function parseLimits(draft: LimitsDraft): LimitsParse {
  const limits: OperatorOverride = {};
  const errors: Partial<Record<LimitKey, string>> = {};
  for (const spec of LIMIT_SPECS) {
    const { mode, value } = draftOf(draft, spec.key);
    if (mode === 'none') limits[spec.key] = null;
    if (mode !== 'set') continue;
    const bad = problem(spec, value);
    if (bad === null) limits[spec.key] = Number(value.trim());
    else errors[spec.key] = bad;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, limits: Object.keys(limits).length === 0 ? null : limits };
}

/** A limit as shown: a count, or "No limit" for null. */
export function formatLimit(value: number | null | undefined): string {
  if (value === undefined) return '—';
  return value === null ? 'No limit' : value.toLocaleString('en-US');
}

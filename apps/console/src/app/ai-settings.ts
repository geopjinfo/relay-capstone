import type { AiBudget, AiBudgetKeyQuery, AiBudgetScope, AiBudgetUpdate } from '@relay/contract';
import type { DataControls } from '../api/ai-settings.js';

/** The api's cap on one budget, $1,000,000,000, as AI_BUDGET_MAX_MICROS in the contract. */
const BUDGET_MAX_MICROS = 1_000_000_000_000_000n;

const DOLLARS = /^\$?(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})?(?:\.(\d{0,6}))?$/;

/**
 * A typed dollar amount as micro-dollar digits, or null when it isn't one. Done on strings and
 * BigInt: `0.1 * 1e6` in floating point is already off by a fraction of a micro-dollar.
 */
export function dollarsToMicros(text: string): string | null {
  const match = DOLLARS.exec(text.trim());
  // Commas only as thousands groups, so a typed 1,2 isn't read as $12.
  if (match === null || (match[1] === undefined && (match[2] ?? '') === '')) return null;
  const [, whole = '0', fraction = ''] = match;
  const micros = BigInt(whole.replaceAll(',', '')) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  return micros <= BUDGET_MAX_MICROS ? micros.toString() : null;
}

/** Dollars and cents when exact, else every place it needs, so a typed $0.000001 reads back. */
export function budgetDollars(micros: string): string {
  const value = BigInt(micros);
  const whole = (value / 1_000_000n).toLocaleString('en-US');
  const fraction = (value % 1_000_000n).toString().padStart(6, '0');
  const shown = fraction.endsWith('0000') ? fraction.slice(0, 2) : fraction.replace(/0+$/, '');
  return `$${whole}.${shown}`;
}

export const BUDGET_SCOPES: Record<AiBudgetScope, string> = {
  workspace: 'Workspace, per month',
  workflow: 'One workflow, per month',
  run: 'Each run',
};

export function budgetName(budget: Pick<AiBudget, 'scope' | 'workflow_id'>): string {
  switch (budget.scope) {
    case 'workspace':
      return 'Workspace monthly budget';
    case 'workflow':
      return `Monthly budget for ${budget.workflow_id ?? ''}`;
    case 'run':
      return budget.workflow_id === null
        ? 'Cap on each run'
        : `Cap on each run of ${budget.workflow_id}`;
  }
}

/** The order an admin reads them in: the workspace, then workflows, then run caps. */
export function sortBudgets(budgets: readonly AiBudget[]): AiBudget[] {
  const rank: Record<AiBudgetScope, number> = { workspace: 0, workflow: 1, run: 2 };
  return [...budgets].sort(
    (a, b) =>
      rank[a.scope] - rank[b.scope] ||
      (a.workflow_id ?? '').localeCompare(b.workflow_id ?? '', 'en'),
  );
}

export function budgetKey(budget: Pick<AiBudget, 'scope' | 'workflow_id'>): AiBudgetKeyQuery {
  return budget.workflow_id === null
    ? { scope: budget.scope }
    : { scope: budget.scope, workflowId: budget.workflow_id };
}

export type BudgetDraftResult =
  | { ok: true; update: AiBudgetUpdate }
  | { ok: false; field: 'workflow' | 'amount'; message: string };

/** The set-budget form as the api's body, with the api's own rules checked first. */
export function budgetUpdateOf(draft: {
  scope: AiBudgetScope;
  workflowId: string;
  amount: string;
}): BudgetDraftResult {
  const workflowId = draft.scope === 'workspace' ? '' : draft.workflowId.trim();
  if (draft.scope === 'workflow' && workflowId === '')
    return { ok: false, field: 'workflow', message: 'Enter the workflow this budget is for.' };
  if (workflowId.length > 512)
    return { ok: false, field: 'workflow', message: 'A workflow id is at most 512 characters.' };
  const limit = dollarsToMicros(draft.amount);
  if (limit === null)
    return {
      ok: false,
      field: 'amount',
      message: 'Enter dollars, up to six decimal places and at most $1,000,000,000.',
    };
  return {
    ok: true,
    update:
      workflowId === ''
        ? { scope: draft.scope, limit_micros: limit }
        : { scope: draft.scope, workflow_id: workflowId, limit_micros: limit },
  };
}

export type ConnectionDraftResult =
  | { ok: true; models: string[] }
  | { ok: false; field: 'provider' | 'baseUrl' | 'models'; message: string };

const PROVIDER = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,62}$/;

/**
 * The add-connection fields other than the key, checked as the api checks them, so a typo is
 * named beside its field instead of coming back as one 400 for the whole body.
 */
export function checkConnectionDraft(draft: {
  provider: string;
  baseUrl: string;
  models: string;
}): ConnectionDraftResult {
  if (!PROVIDER.test(draft.provider))
    return {
      ok: false,
      field: 'provider',
      message:
        'Use lowercase letters, digits, dashes or underscores, starting with a letter or digit.',
    };
  const url = URL.parse(draft.baseUrl);
  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.href !== draft.baseUrl ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/.test(draft.baseUrl) ||
    draft.baseUrl.length > 250
  )
    return {
      ok: false,
      field: 'baseUrl',
      message:
        'Enter an https address with no sign-in, query or fragment, as a browser writes it (https://api.example.com/v1).',
    };
  const models = draft.models.split(/[\s,]+/).filter((model) => model !== '');
  if (models.length === 0 || models.length > 100)
    return { ok: false, field: 'models', message: 'List 1 to 100 models, one per line.' };
  const bad = models.find((model) => !MODEL.test(model));
  if (bad !== undefined)
    return {
      ok: false,
      field: 'models',
      message: `${bad} isn't a model name the gateway accepts.`,
    };
  if (new Set(models).size !== models.length)
    return { ok: false, field: 'models', message: 'List each model once.' };
  return { ok: true, models };
}

/** The api's key rule: 8 to 4096 printable ASCII characters, no spaces. */
export function validApiKey(key: string): boolean {
  return /^[!-~]{8,4096}$/.test(key);
}

/** The parts of a connection's health a card shows (REQ-421). */
interface HealthView {
  readonly state: 'closed' | 'open' | 'half_open';
  readonly consecutiveFailures: number;
  readonly retryInMs: number | null;
  readonly window: {
    readonly calls: number;
    readonly failures: number;
    readonly errorRate: number | null;
    readonly p95Ms: number | null;
  };
}

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

function percentText(rate: number): string {
  const percent = Math.round(rate * 100);
  return percent === 0 && rate > 0 ? '<1%' : `${String(percent)}%`;
}

/** One line on a connection's card: the breaker first, then the last 5 minutes. */
export function connectionHealthText(health: HealthView | undefined, breaker: boolean): string {
  if (health === undefined) return 'No calls since the gateway started';
  if (health.state === 'open') {
    const after = `after ${plural(health.consecutiveFailures, 'failure', 'failures')} in a row`;
    // The cool-down can end between the gateway's answer and this render.
    if (health.retryInMs === null || health.retryInMs <= 0)
      return `Skipped ${after}; the next call will try it again`;
    const seconds = Math.ceil(health.retryInMs / 1_000);
    return `Skipped for ${plural(seconds, 'second', 'seconds')} ${after}`;
  }
  if (health.state === 'half_open') return "Trying one call to see if it's back";
  const { calls, failures, errorRate, p95Ms } = health.window;
  const recent =
    calls === 0
      ? 'No calls in the last 5 minutes'
      : `${plural(calls, 'call', 'calls')}, ${String(failures)} failed (${percentText(errorRate ?? 0)})${p95Ms === null ? '' : `, p95 ${String(p95Ms)} ms`}`;
  return !breaker && health.consecutiveFailures > 0
    ? `${recent}. ${plural(health.consecutiveFailures, 'failure', 'failures')} in a row; the breaker is off`
    : recent;
}

const REGION_TEXT = { eu: 'EU', us: 'US', global: 'Global' } as const;

/** The data line on a connection's card (REQ-420), in the operator's words, never a guess. */
export function dataControlsText(controls: DataControls | undefined): string {
  if (controls === undefined) return 'Not reported by the gateway';
  const parts = [
    controls.region === null ? 'Region not stated' : `${REGION_TEXT[controls.region]} region`,
    controls.zeroRetention ? 'no data retention' : 'may keep data',
  ];
  if (controls.dataCollection === 'deny') parts.push('no data collection');
  return parts.join(', ');
}

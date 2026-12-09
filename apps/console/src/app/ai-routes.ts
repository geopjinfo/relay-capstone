import type { EvalRun } from '@relay/contract';
import type {
  DataControls,
  ProviderConnection,
  RouteChange,
  RouteInput,
  RouteRequires,
  RouteStep,
  RouteVersion,
} from '../api/ai-settings.js';

/** The gateway's rules for a route (REQ-415), checked here so a bad draft never leaves the page. */
export const ROUTE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
export const ROUTE_MAX_STEPS = 8;
export const MIN_TIMEOUT_S = 1;
export const MAX_TIMEOUT_S = 120;
export const DEFAULT_TIMEOUT_S = 30;

/** One step as the form holds it: text inputs stay text until the save. */
export interface StepDraft {
  readonly key: number;
  connectionId: string;
  model: string;
  timeoutSeconds: string;
  fallback: boolean;
}

export interface RouteDraft {
  name: string;
  steps: StepDraft[];
  /** Carried through an edit unchanged, so saving a new version keeps the route's rule. */
  requires?: RouteRequires | undefined;
  /** Repeat temperature-0 calls may come from the gateway's exact-match cache (REQ-422). */
  cache?: boolean | undefined;
}

/** Which control of a step a problem is about, when it is about one. */
export type StepPart = 'connection' | 'model' | 'timeout';

/** A problem with the draft: the name, the cache, or a step by its index (0-based). */
export type DraftProblem =
  | { readonly field: 'name'; readonly message: string }
  | { readonly field: 'cache'; readonly message: string }
  | { readonly field: 'gate'; readonly message: string }
  | { readonly field: 'steps'; readonly message: string }
  | {
      readonly field: 'step';
      readonly index: number;
      readonly part: StepPart | null;
      readonly message: string;
    };

let nextKey = 0;

export function emptyStep(): StepDraft {
  nextKey += 1;
  return {
    key: nextKey,
    connectionId: '',
    model: '',
    timeoutSeconds: String(DEFAULT_TIMEOUT_S),
    fallback: true,
  };
}

/** The draft for editing a saved version, or a new route when there is none. */
export function draftOf(route: RouteVersion | null): RouteDraft {
  if (route === null) return { name: '', steps: [emptyStep()] };
  const steps = route.steps.map((step) => ({
    ...emptyStep(),
    connectionId: step.connectionId,
    model: step.model,
    timeoutSeconds: String(step.timeoutMs / 1000),
    fallback: step.fallback,
  }));
  // A retired route has no steps; bringing it back starts from one empty step.
  return {
    name: route.alias,
    steps: steps.length === 0 ? [emptyStep()] : steps,
    ...(route.requires === undefined ? {} : { requires: route.requires }),
    ...(route.cache === true ? { cache: true } : {}),
  };
}

/** Moves the step at `from` one place up (-1) or down (+1); out of range leaves it. */
export function moveStep(steps: readonly StepDraft[], from: number, by: -1 | 1): StepDraft[] {
  const to = from + by;
  if (to < 0 || to >= steps.length) return [...steps];
  const next = [...steps];
  const [moved] = next.splice(from, 1);
  if (moved !== undefined) next.splice(to, 0, moved);
  return next;
}

function timeoutOf(text: string): number | null {
  if (!/^\d+(\.\d{1,3})?$/.test(text.trim())) return null;
  const seconds = Number(text);
  return seconds >= MIN_TIMEOUT_S && seconds <= MAX_TIMEOUT_S ? seconds : null;
}

/**
 * The first problem, in page order, or the body to send. A new route (no version) is sent as
 * version 0, which the gateway reads as "must not exist yet", so it never replaces a route
 * someone else just made; `taken` catches the names this page already lists.
 */
export function checkDraft(
  draft: RouteDraft,
  expectedVersion: number | null,
  taken: ReadonlySet<string> = new Set(),
  controlsOf: (connectionId: string) => DataControls | undefined = () => undefined,
): { ok: true; alias: string; input: RouteInput } | { ok: false; problem: DraftProblem } {
  if (expectedVersion === null && taken.has(draft.name)) {
    return {
      ok: false,
      problem: {
        field: 'name',
        message: `A route named ${draft.name} already exists. Edit or bring it back instead.`,
      },
    };
  }
  if (!ROUTE_NAME.test(draft.name)) {
    return {
      ok: false,
      problem: {
        field: 'name',
        message:
          'Use lowercase letters, digits and hyphens, starting with a letter, up to 40 characters.',
      },
    };
  }
  if (draft.steps.length === 0 || draft.steps.length > ROUTE_MAX_STEPS) {
    return {
      ok: false,
      problem: { field: 'steps', message: `A route has 1 to ${String(ROUTE_MAX_STEPS)} steps.` },
    };
  }
  const seen = new Set<string>();
  const steps: RouteStep[] = [];
  for (const [index, step] of draft.steps.entries()) {
    const at = (part: StepPart, message: string): { ok: false; problem: DraftProblem } => ({
      ok: false,
      problem: { field: 'step', index, part, message: `Step ${String(index + 1)}: ${message}` },
    });
    if (step.connectionId === '') return at('connection', 'choose a connection.');
    if (step.model === '') return at('model', 'choose a model.');
    const seconds = timeoutOf(step.timeoutSeconds);
    if (seconds === null) {
      return at(
        'timeout',
        `the timeout is ${String(MIN_TIMEOUT_S)} to ${String(MAX_TIMEOUT_S)} seconds.`,
      );
    }
    const missed = unmet(controlsOf(step.connectionId), draft.requires);
    if (missed !== null) return at('connection', missed);
    const pair = `${step.connectionId}/${step.model}`;
    if (seen.has(pair)) return at('model', 'that connection and model are already a step.');
    seen.add(pair);
    steps.push({
      connectionId: step.connectionId,
      model: step.model,
      timeoutMs: Math.round(seconds * 1000),
      fallback: step.fallback,
    });
  }
  return {
    ok: true,
    alias: draft.name,
    input: {
      steps,
      ...(draft.requires === undefined ? {} : { requires: draft.requires }),
      ...(draft.cache === true ? { cache: true as const } : {}),
      expectedVersion: expectedVersion ?? 0,
    },
  };
}

/**
 * Where the api's `invalid_route_step` refusal belongs. Its message names the step and what is
 * wrong ("Step 2 names a model without structured output"), and the console takes only the
 * message from an error body.
 */
export function refusedStep(message: string): { index: number; part: StepPart | null } | null {
  const match = /^Step (\d+) (.*)$/.exec(message);
  if (match === null) return null;
  const index = Number(match[1]) - 1;
  if (index < 0 || index >= ROUTE_MAX_STEPS) return null;
  const named = /^names an? (connection|model)\b/.exec(match[2] ?? '')?.[1];
  return { index, part: named === 'connection' || named === 'model' ? named : null };
}

/** "openai · gpt-4.1-mini", or the id's start when the connection isn't known to this page. */
export type ConnectionName = (connectionId: string) => string;

/** Names a connection by its provider, with its key's last four when two share a provider. */
export function connectionNamer(
  connections: readonly Pick<ProviderConnection, 'id' | 'provider' | 'keyLastFour'>[] | undefined,
): ConnectionName {
  return (connectionId) => {
    const found = connections?.find((c) => c.id === connectionId);
    if (found === undefined) return `connection ${connectionId.slice(0, 8)}`;
    const shared = (connections ?? []).filter((c) => c.provider === found.provider).length > 1;
    return shared ? `${found.provider} (key …${found.keyLastFour})` : found.provider;
  };
}

export function stepLabel(step: RouteStep, name: ConnectionName): string {
  return `${name(step.connectionId)} · ${step.model}`;
}

export function stepDetail(step: RouteStep): string {
  const seconds = `${String(step.timeoutMs / 1000)} s`;
  return step.fallback ? `${seconds}, then the next step` : `${seconds}, then the call fails`;
}

/** One line per change in a save's diff, in the order the api gave them. */
export function describeChanges(change: RouteChange, name: ConnectionName): string[] {
  if (change.route.retired) return ['Retired: calls naming this route are refused.'];
  if (change.previousVersion === null) {
    const n = change.route.steps.length;
    return [`New route with ${String(n)} ${n === 1 ? 'step' : 'steps'}.`];
  }
  if (change.changes.length === 0) return ['No step changed.'];
  return change.changes.map((c) => {
    switch (c.kind) {
      case 'added':
        return `Added step ${String(c.index + 1)}: ${stepLabel(c.step, name)}.`;
      case 'removed':
        return `Removed ${stepLabel(c.step, name)}.`;
      case 'changed':
        return `Step ${String(c.index + 1)}, ${stepLabel(c.to, name)}: ${stepDetail(c.from)} became ${stepDetail(c.to)}.`;
      case 'moved':
        return `Moved ${stepLabel(c.step, name)} from step ${String(c.from + 1)} to ${String(c.to + 1)}.`;
    }
  });
}

const REGION_NAME = { eu: 'EU', us: 'US' } as const;

/**
 * Why a connection can't be a step of a route with these requirements, or null when it can. A
 * gateway that doesn't report controls is left to refuse on save, as it checks the same rule.
 */
function unmet(controls: DataControls | undefined, requires: RouteRequires | undefined) {
  if (controls === undefined || requires === undefined) return null;
  if (requires.region !== undefined && controls.region !== requires.region) {
    const region = REGION_NAME[requires.region];
    return `the route is ${region} only, and this connection isn't marked ${region}.`;
  }
  if (requires.zeroRetention === true && !controls.zeroRetention) {
    return "the route needs no data retention, and this connection doesn't promise it.";
  }
  return null;
}

/** The form's two controls as the stored rule; no requirement at all is stored as none. */
export function requiresOf(
  region: '' | 'eu' | 'us',
  zeroRetention: boolean,
): RouteRequires | undefined {
  if (region === '' && !zeroRetention) return undefined;
  return {
    ...(region === '' ? {} : { region }),
    ...(zeroRetention ? { zeroRetention: true as const } : {}),
  };
}

/** "EU only, no data retention", or "None" for a route that asks nothing. */
export function requiresText(requires: RouteRequires | undefined): string {
  const parts: string[] = [];
  if (requires?.region !== undefined) parts.push(`${REGION_NAME[requires.region]} only`);
  if (requires?.zeroRetention === true) parts.push('no data retention');
  return parts.length === 0 ? 'None' : parts.join(', ');
}

/** The gateway's diff covers steps only, so a change to the requirements gets its own line. */
export function describeRequires(
  before: RouteRequires | undefined,
  after: RouteRequires | undefined,
): string | null {
  const from = requiresText(before);
  const to = requiresText(after);
  return from === to ? null : `Data requirements: ${from} became ${to}.`;
}

/** The cache isn't in the step diff either, so turning it on or off gets its own line. */
export function describeCache(before: boolean, after: boolean): string | null {
  if (before === after) return null;
  return after ? 'Cache: now answers repeat calls.' : 'Cache: turned off.';
}

/** Live routes first by name, then retired ones by name. */
export function sortRoutes(routes: readonly RouteVersion[]): RouteVersion[] {
  return [...routes].sort(
    (a, b) => Number(a.retired) - Number(b.retired) || a.alias.localeCompare(b.alias),
  );
}

/**
 * A gated change's eval runs (REQ-501): finished runs pinned to a route version. `base` ran on
 * the version being replaced; `head` is every other one, since the new steps are scored on a
 * candidate route the editor can't know.
 */
export function gateRuns(
  runs: readonly EvalRun[],
  alias: string,
  version: number,
): { readonly base: EvalRun[]; readonly head: EvalRun[] } {
  const done = runs.filter(
    (r) => r.state === 'succeeded' && r.route !== null && r.route_version !== null,
  );
  const onBase = (r: EvalRun) => r.route === alias && r.route_version === version;
  return { base: done.filter(onBase), head: done.filter((r) => !onBase(r)) };
}

/** How a gated change goes ahead: scored on two runs, or past the gate with a reason. */
export type GateChoice =
  | { readonly mode: 'evidence'; readonly base: string; readonly head: string }
  | { readonly mode: 'override'; readonly reason: string };

/** What a gated save adds to its body, or the first thing the form still needs. */
export function gateProof(
  choice: GateChoice,
): { ok: true; proof: Pick<RouteInput, 'evidence' | 'override'> } | { ok: false; message: string } {
  if (choice.mode === 'override') {
    const reason = choice.reason.trim();
    if (reason === '') return { ok: false, message: 'Say why this change skips its eval gate.' };
    if (reason.length > 500) return { ok: false, message: 'Keep the reason to 500 characters.' };
    return { ok: true, proof: { override: { reason } } };
  }
  if (choice.base === '') {
    return { ok: false, message: 'Choose a run on the version this change replaces.' };
  }
  if (choice.head === '') return { ok: false, message: 'Choose a run on the new steps.' };
  return { ok: true, proof: { evidence: { base_run: choice.base, head_run: choice.head } } };
}

/** A run as a choice reads: where it ran, which suite version, when, and its id. */
export function gateRunLabel(r: EvalRun): string {
  const where =
    r.route === null || r.route_version === null
      ? 'no route'
      : `${r.route} v${String(r.route_version)}`;
  return `${where}, suite version ${String(r.suite_version)}, ${new Date(r.created_at).toLocaleString()} (${r.id})`;
}

/** Refusals about a gated change, shown by its gate rather than on a step. */
export const GATE_CODES: ReadonlySet<string> = new Set([
  'route_eval_required',
  'invalid_route_evidence',
  'route_eval_below_threshold',
]);

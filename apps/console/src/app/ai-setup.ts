import type { AiDefaultRoute } from '@relay/contract';
import type { RouteTestResult, RouteVersion } from '../api/ai-settings.js';
import type { ConnectionName } from './ai-routes.js';

/** The three AI setup steps (REQ-426), in the order a new workspace takes them. */
export type SetupStepKey = 'connection' | 'default_route' | 'test';
export type SetupState = 'done' | 'next' | 'later';

export interface SetupStep {
  readonly key: SetupStepKey;
  readonly title: string;
  readonly state: SetupState;
  readonly detail: string;
}

export interface SetupFacts {
  /** Connections that are on; an off one can't serve a call. */
  readonly liveConnections: number;
  /** The default route when it is set and live, else null. */
  readonly defaultRoute: string | null;
  /** The route whose last test from this browser answered. */
  readonly testedRoute: string | null;
  /** A default that is stored but retired, so the step can say so. */
  readonly retiredDefault?: string | null;
}

/** Each step is done on its own facts; the first one not done is next, the rest wait. */
export function setupSteps(facts: SetupFacts): SetupStep[] {
  const done: Record<SetupStepKey, boolean> = {
    connection: facts.liveConnections > 0,
    default_route: facts.defaultRoute !== null,
    test: facts.defaultRoute !== null && facts.testedRoute === facts.defaultRoute,
  };
  const rows: { key: SetupStepKey; title: string; detail: string }[] = [
    {
      key: 'connection',
      title: 'Add a provider key',
      detail: done.connection
        ? `${String(facts.liveConnections)} ${facts.liveConnections === 1 ? 'connection is' : 'connections are'} on.`
        : 'Add a key under Provider connections, test it, then turn it on.',
    },
    {
      key: 'default_route',
      title: 'Pick a default route',
      detail:
        facts.defaultRoute !== null
          ? `New AI steps start on ${facts.defaultRoute}.`
          : facts.retiredDefault != null
            ? `The default, ${facts.retiredDefault}, is retired. Pick a live route under Routes for runs.`
            : 'Make a route under Routes, then pick it under Routes for runs.',
    },
    {
      key: 'test',
      title: 'Run a test prompt',
      detail: done.test
        ? `${facts.defaultRoute ?? ''} answered a test prompt.`
        : 'Send one short prompt through the default route, as a run would.',
    },
  ];
  let nextGiven = false;
  return rows.map((row) => {
    if (done[row.key]) return { ...row, state: 'done' };
    const state: SetupState = nextGiven ? 'later' : 'next';
    nextGiven = true;
    return { ...row, state };
  });
}

/** One line for a test's outcome, with the connection named as the routes list names it. */
export function routeTestText(result: RouteTestResult, name: ConnectionName): string {
  const took = `${String(result.latencyMs)} ms`;
  if (!result.ok) {
    return `${result.alias} failed after ${took}: ${result.error.message} (${result.error.code}).`;
  }
  const who = result.connectionId === null ? 'The route' : name(result.connectionId);
  const model = result.model === null ? '' : ` · ${result.model}`;
  const fallback = result.fallback ? ', after an earlier step failed' : '';
  const answer = result.answer.trim() === '' ? 'an empty answer' : `“${result.answer.trim()}”`;
  return `${result.alias}: ${who}${model} answered in ${took}${fallback}: ${answer}.`;
}

const TESTED = 'relay.aiSetup.testedRoute';
// What this tab couldn't store (storage off or full); forgotten on reload.
let held: string | null | undefined;

/** Kept in this browser only: the steps are a nudge, and a test leaves its own audit row. */
export function readTestedRoute(): string | null {
  if (held !== undefined) return held;
  try {
    return window.localStorage.getItem(TESTED);
  } catch {
    return null;
  }
}

export function writeTestedRoute(route: string | null): void {
  try {
    if (route === null) window.localStorage.removeItem(TESTED);
    else window.localStorage.setItem(TESTED, route);
    held = undefined;
  } catch {
    held = route;
  }
}

/**
 * Whether AI templates should say they need a provider (REQ-426): the workspace has no live
 * default route for new AI steps. False while either read is missing, so it never warns on a guess.
 */
export function aiProviderMissing(
  defaultRoute: AiDefaultRoute | undefined,
  routes: readonly Pick<RouteVersion, 'alias' | 'retired'>[] | undefined,
): boolean {
  if (defaultRoute === undefined || routes === undefined) return false;
  const name = defaultRoute.route;
  return name === null || !routes.some((r) => r.alias === name && !r.retired);
}

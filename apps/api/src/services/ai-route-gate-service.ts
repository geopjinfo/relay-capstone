import {
  AiRouteGates,
  type AiRouteGate,
  type AiRouteGatesWrite,
  type ErrorDetail,
  type RouteChangeEvidence,
  type RouteChangeOverride,
} from '@relay/contract';
import type {
  AuditRepository,
  EvalRun,
  EvalRunRepository,
  EvalSuiteRepository,
  SettingsRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { RouteStep } from '../lib/gateway-admin-client.js';
import type { AiRouteService } from './ai-route-service.js';
import { recordAudit } from './audit.js';
import { compareResults } from './eval-run-service.js';
import { fail, ok, type Result } from './result.js';

/** The workspace setting that holds the route gates; not a runtime setting, so not listed there. */
export const ROUTE_GATES_KEY = 'ai_route_gates';

export interface RouteGateRepositories {
  readonly settings: Pick<SettingsRepository, 'get' | 'put'>;
  readonly evalSuites: Pick<EvalSuiteRepository, 'latest'>;
  readonly evalRuns: Pick<EvalRunRepository, 'get' | 'results'>;
  readonly audit: AuditRepository;
}

/** What a gated save may carry beside its steps (REQ-501 part two). */
export interface RouteChangeProof {
  readonly evidence?: RouteChangeEvidence | undefined;
  readonly override?: RouteChangeOverride | undefined;
}

/** Why a save may go ahead, for its audit row. */
export type GateVerdict =
  | { readonly kind: 'ungated' }
  | {
      readonly kind: 'passed';
      readonly suite: string;
      readonly baseRun: string;
      readonly headRun: string;
      /** Head minus base, in pass-rate points, rounded to a tenth. */
      readonly deltaPoints: number;
      readonly maxDropPoints: number;
    }
  | {
      readonly kind: 'overridden';
      readonly suite: string;
      readonly reason: string;
      readonly maxDropPoints: number;
    };

export interface AiRouteGateService {
  get(workspaceId: string): Promise<Result<AiRouteGates>>;
  put(
    workspaceId: string,
    write: AiRouteGatesWrite,
    source: AuditSource,
  ): Promise<Result<AiRouteGates>>;
  /**
   * Checks a route save against the route's gate, before the save reaches the gateway. A failure
   * means the save must not be sent.
   */
  check(
    workspaceId: string,
    alias: string,
    change: { readonly steps: readonly RouteStep[]; readonly expectedVersion?: number | undefined },
    proof: RouteChangeProof,
  ): Promise<Result<GateVerdict>>;
}

const StoredValue = AiRouteGates.pick({ gates: true });

const conflict = () =>
  fail('revision_conflict', 'The route gates changed. Read them again and retry.');

const badEvidence = (path: string, message: string): Result<never> =>
  fail('invalid_route_evidence', message, [{ code: 'invalid_route_evidence', path, message }]);

/** One step as the gateway compares it: these four fields, in this order. */
const stepKey = (s: RouteStep): string =>
  JSON.stringify([s.connectionId, s.model, s.timeoutMs, s.fallback]);

const sameSteps = (a: readonly RouteStep[], b: readonly RouteStep[]): boolean =>
  a.length === b.length && a.every((s, i) => b[i] !== undefined && stepKey(s) === stepKey(b[i]));

/** Pass-rate delta in points, rounded to a tenth so 2/5 to 3/5 reads 20, not 19.999. */
const points = (delta: number): number => Math.round(delta * 1000) / 10;

/**
 * Route gates (REQ-501 part two, D-1679). A gate names the eval suite a route's changes are scored
 * on and the most pass-rate points a change may lose. A gated save sends two finished runs of that
 * suite: one on the version it replaces and one on a version, of any route, with exactly the new
 * steps. They are compared case by case as REQ-501 part one does, and a bigger drop is refused
 * unless the save carries an override with a reason, which is audited.
 */
export function createAiRouteGateService(deps: {
  readonly uow: (workspaceId: string) => UnitOfWork<RouteGateRepositories>;
  readonly routes: Pick<AiRouteService, 'history'>;
}): AiRouteGateService {
  async function stored(
    settings: RouteGateRepositories['settings'],
  ): Promise<{ readonly value: AiRouteGates; readonly readable: boolean }> {
    const row = await settings.get(ROUTE_GATES_KEY);
    if (row === undefined) return { value: { gates: {}, version: 0 }, readable: true };
    const parsed = StoredValue.safeParse(row.value);
    return {
      value: { gates: parsed.success ? parsed.data.gates : {}, version: row.version },
      readable: parsed.success,
    };
  }

  /** The evidence runs, checked against the gate; the head run's route version is checked after. */
  function checkRuns(
    alias: string,
    gate: AiRouteGate,
    expectedVersion: number,
    base: EvalRun | null,
    head: EvalRun | null,
    evidence: RouteChangeEvidence,
  ): Result<{ readonly route: string; readonly version: number }> {
    const sides = [
      ['evidence.base_run', evidence.base_run, base],
      ['evidence.head_run', evidence.head_run, head],
    ] as const;
    for (const [path, id, run] of sides) {
      if (run === null) return badEvidence(path, `no eval run ${id} in this workspace`);
      if (run.state !== 'succeeded') {
        return badEvidence(path, `eval run ${id} is ${run.state}; it must have succeeded`);
      }
      if (run.suiteName !== gate.suite) {
        return badEvidence(path, `eval run ${id} is of suite ${run.suiteName}, not ${gate.suite}`);
      }
      if (run.route === null || run.routeVersion === null) {
        return badEvidence(path, `eval run ${id} did not run on a pinned route version`);
      }
    }
    // The same suite version, so both runs scored the same cases and one can't drop the hard ones.
    if (base !== null && head !== null && head.suiteVersion !== base.suiteVersion) {
      return badEvidence(
        'evidence.head_run',
        `the head run is of suite version ${String(head.suiteVersion)} and the base run of ${String(base.suiteVersion)}; both must run the same version`,
      );
    }
    if (base?.route !== alias || base.routeVersion !== expectedVersion) {
      return badEvidence(
        'evidence.base_run',
        `the base run must be on ${alias} version ${String(expectedVersion)}, the version this change replaces`,
      );
    }
    if (head?.route == null || head.routeVersion === null) {
      return badEvidence('evidence.head_run', 'the head run did not run on a pinned route version');
    }
    return ok({ route: head.route, version: head.routeVersion });
  }

  return {
    get: (workspaceId) =>
      deps.uow(workspaceId).transaction(async ({ settings }) => ok((await stored(settings)).value)),

    async put(workspaceId, write, source) {
      return deps.uow(workspaceId).transaction(async ({ settings, evalSuites, audit }) => {
        const { value: current, readable } = await stored(settings);
        if (current.version !== write.version) return conflict();
        const missing: ErrorDetail[] = [];
        for (const [alias, gate] of Object.entries(write.gates)) {
          if ((await evalSuites.latest(gate.suite)) === null) {
            missing.push({
              code: 'invalid_request',
              path: `body.gates.${alias}.suite`,
              message: `no eval suite named ${gate.suite} in this workspace`,
            });
          }
        }
        if (missing.length > 0) {
          return fail(
            'invalid_request',
            'A route gate names an eval suite that does not exist',
            missing,
          );
        }
        if (readable && JSON.stringify(current.gates) === JSON.stringify(write.gates)) {
          return ok(current);
        }
        // Route gates are a session-only surface, so there is always a signed-in admin here.
        if (source.actorId === null) throw new Error('a route gate change needs a signed-in user');
        const saved = await settings.put(
          ROUTE_GATES_KEY,
          write.version,
          { gates: write.gates },
          source.actorId,
        );
        if (saved === undefined) return conflict();
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'ai_route_gates_changed',
          targetType: 'ai_route_gates',
          targetId: workspaceId,
          summary: { before: current.gates, after: write.gates },
        });
        return ok({ gates: write.gates, version: saved.after.version });
      });
    },

    async check(workspaceId, alias, change, proof) {
      const uow = deps.uow(workspaceId);
      const gates = await uow.transaction(async ({ settings }) => {
        const { value, readable } = await stored(settings);
        // Fails closed: a gate row this version can't read must not let every change through.
        return readable
          ? ok(value.gates)
          : fail<AiRouteGates['gates']>(
              'internal_error',
              'The route gates could not be read; an admin saves them again',
            );
      });
      if (!gates.ok) return gates;
      const gate = Object.hasOwn(gates.value, alias) ? gates.value[alias] : undefined;
      // A new route replaces nothing, so there is no earlier version to score it against.
      if (gate === undefined || change.expectedVersion === 0) return ok({ kind: 'ungated' });
      if (proof.override !== undefined) {
        return ok({
          kind: 'overridden',
          suite: gate.suite,
          reason: proof.override.reason,
          maxDropPoints: gate.max_drop_points,
        });
      }
      const { evidence } = proof;
      if (evidence === undefined) {
        return fail(
          'route_eval_required',
          `Route ${alias} is gated on eval suite ${gate.suite}: send evidence (a run on the current version and one on the new steps) or an override with a reason`,
        );
      }
      const { expectedVersion } = change;
      if (expectedVersion === undefined) {
        return badEvidence(
          'expectedVersion',
          'a gated change names the version it replaces as expectedVersion',
        );
      }

      const runs = await uow.transaction(async ({ evalRuns }) =>
        ok({
          base: await evalRuns.get(evidence.base_run),
          head: await evalRuns.get(evidence.head_run),
        }),
      );
      if (!runs.ok) return runs;
      const { base, head } = runs.value;
      const checked = checkRuns(alias, gate, expectedVersion, base, head, evidence);
      if (!checked.ok) return { ok: false, error: checked.error };
      const pinned = checked.value;

      // The gateway's record of the head run's version, read with no transaction open.
      const history = await deps.routes.history(workspaceId, pinned.route);
      if (!history.ok) {
        return history.error.code === 'not_found'
          ? badEvidence('evidence.head_run', `route ${pinned.route} no longer exists`)
          : { ok: false, error: history.error };
      }
      const version = history.value.versions.find((v) => v.version === pinned.version);
      if (version === undefined || !sameSteps(version.steps, change.steps)) {
        return badEvidence(
          'evidence.head_run',
          `the head run's route ${pinned.route} version ${String(pinned.version)} does not have exactly the new steps`,
        );
      }

      const results = await uow.transaction(async ({ evalRuns }) =>
        ok({
          base: await evalRuns.results(evidence.base_run),
          head: await evalRuns.results(evidence.head_run),
        }),
      );
      if (!results.ok) return results;
      const { passRate, counts } = compareResults(results.value.base, results.value.head);
      if (passRate.delta === null) {
        return badEvidence(
          'evidence',
          `the two runs share no scored case (compared ${String(counts.compared)})`,
        );
      }
      const deltaPoints = points(passRate.delta);
      if (-deltaPoints > gate.max_drop_points) {
        const message = `the pass rate fell ${String(-deltaPoints)} points over ${String(counts.compared)} cases; the gate allows ${String(gate.max_drop_points)}`;
        return fail('route_eval_below_threshold', `Route ${alias}: ${message}`, [
          { code: 'route_eval_below_threshold', path: 'evidence', message },
        ]);
      }
      return ok({
        kind: 'passed',
        suite: gate.suite,
        baseRun: evidence.base_run,
        headRun: evidence.head_run,
        deltaPoints,
        maxDropPoints: gate.max_drop_points,
      });
    },
  };
}

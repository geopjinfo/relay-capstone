import { randomUUID } from 'node:crypto';
import type {
  AuditRepository,
  EvalResult,
  EvalRun,
  EvalRunRepository,
  EvalScheduleRepository,
  EvalScheduleRow,
  EvalSuite,
  EvalSuiteRepository,
  PageKey,
  UnitOfWork,
} from '@relay/db';
import { canonicalTimeZone, checkCron, isJsonObject, nextFireAfter } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { canonicalJson } from '../lib/canonical-json.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
import type { AiRouteService } from './ai-route-service.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export type { EvalResult, EvalRun, EvalScheduleRow } from '@relay/db';

/** Runs a workspace may have queued or running at once, and runs one list shows. */
// EVAL_SUITE_LIMITS.activeRuns in the contract; the worker's schedule fire holds the same cap.
export const EVAL_RUN_ACTIVE_LIMIT = 3;
const RUNS_LISTED = 100;
// Its own list name, so another list's cursor is refused here.
const EVAL_RUNS_LIST = 'eval_runs';

export interface EvalRunRepos {
  readonly evalSuites: EvalSuiteRepository;
  readonly evalRuns: EvalRunRepository;
  readonly evalSchedules: EvalScheduleRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface ConfusionMatrix {
  readonly field: string;
  /** Each enum value as JSON text, then null for an answer outside the enum. */
  readonly labels: readonly (string | null)[];
  /** counts[expected][answered], indexed like labels. */
  readonly counts: readonly (readonly number[])[];
}

export interface EvalRunSummary {
  readonly total: number;
  readonly done: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly passRate: number | null;
  readonly confusion: readonly ConfusionMatrix[];
  readonly tokens: { readonly prompt: number; readonly completion: number };
  readonly costMicros: string;
  readonly unpriced: number;
  readonly latencyMs: { readonly p50: number; readonly p95: number } | null;
}

export interface EvalCaseChange {
  readonly caseId: string;
  readonly change: 'fixed' | 'broke' | 'answer_changed';
  readonly base: EvalResult;
  readonly head: EvalResult;
}

export interface EvalRunComparison {
  readonly base: EvalRun;
  readonly head: EvalRun;
  readonly passRate: {
    readonly base: number | null;
    readonly head: number | null;
    readonly delta: number | null;
  };
  readonly counts: {
    readonly compared: number;
    readonly fixed: number;
    readonly broke: number;
    readonly answerChanged: number;
    readonly unchanged: number;
  };
  readonly changes: readonly EvalCaseChange[];
  readonly onlyInBase: readonly string[];
  readonly onlyInHead: readonly string[];
}

export interface EvalRunView {
  readonly run: EvalRun;
  readonly summary: EvalRunSummary;
  readonly results: readonly EvalResult[];
}

/** What a start asks for: a suite version, and a route to call instead of the suite's model. */
export interface EvalRunStartSpec {
  readonly version?: number | undefined;
  readonly route?: string | undefined;
  readonly routeVersion?: number | undefined;
}

/** Eval runs of a workspace's suites (REQ-283 part two, D-1672). */
export interface EvalRunService {
  /** `workspaceId` is the one runs are stored in, whose gateway routes a start may name (REQ-500 part three). */
  start(
    name: string,
    spec: EvalRunStartSpec,
    workspaceId: string,
    source: AuditSource,
  ): Promise<Result<EvalRun>>;
  list(
    suite: string | undefined,
    cursor?: string,
  ): Promise<Result<{ readonly runs: readonly EvalRun[]; readonly nextCursor: string | null }>>;
  get(id: string): Promise<Result<EvalRunView>>;
  cancel(id: string, source: AuditSource): Promise<Result<EvalRun>>;
  /**
   * Run `id` against the earlier run `against` of the same suite, case by case (REQ-501). Either
   * may be unfinished: only cases both have scored are compared.
   */
  compare(id: string, against: string): Promise<Result<EvalRunComparison>>;
  /** A suite's schedule (REQ-500 part two, D-1676). */
  schedule(name: string): Promise<Result<EvalScheduleRow>>;
  /** Saves it, starting again from now; `created` when the suite had none. */
  setSchedule(
    name: string,
    spec: {
      readonly cron: string;
      readonly timezone?: string | undefined;
      readonly paused?: boolean | undefined;
    },
    source: AuditSource,
  ): Promise<Result<{ readonly row: EvalScheduleRow; readonly created: boolean }>>;
  removeSchedule(name: string, source: AuditSource): Promise<Result<null>>;
}

const ratio = (n: number, of: number): number | null => (of === 0 ? null : n / of);

/**
 * Case-by-case diff of two runs' results, matched by case id so versions that reorder or add
 * cases still line up. Pass rates are over the cases both scored (REQ-501).
 */
export function compareResults(
  base: readonly EvalResult[],
  head: readonly EvalResult[],
): Omit<EvalRunComparison, 'base' | 'head'> {
  const before = new Map(base.map((r) => [r.caseId, r]));
  const headIds = new Set(head.map((r) => r.caseId));
  const changes: EvalCaseChange[] = [];
  let compared = 0;
  let basePassed = 0;
  let headPassed = 0;
  let unchanged = 0;
  for (const now of [...head].sort((a, b) => a.caseIndex - b.caseIndex)) {
    const was = before.get(now.caseId);
    if (was === undefined) continue;
    compared += 1;
    const wasPass = was.outcome === 'pass';
    const isPass = now.outcome === 'pass';
    if (wasPass) basePassed += 1;
    if (isPass) headPassed += 1;
    if (!wasPass && isPass)
      changes.push({ caseId: now.caseId, change: 'fixed', base: was, head: now });
    else if (wasPass && !isPass)
      changes.push({ caseId: now.caseId, change: 'broke', base: was, head: now });
    else if (
      was.outcome !== now.outcome ||
      was.errorCode !== now.errorCode ||
      canonicalJson(was.output) !== canonicalJson(now.output) ||
      canonicalJson([...was.mismatched].sort()) !== canonicalJson([...now.mismatched].sort())
    )
      changes.push({ caseId: now.caseId, change: 'answer_changed', base: was, head: now });
    else unchanged += 1;
  }
  const b = ratio(basePassed, compared);
  const h = ratio(headPassed, compared);
  const count = (c: EvalCaseChange['change']): number =>
    changes.filter((x) => x.change === c).length;
  return {
    passRate: { base: b, head: h, delta: b === null || h === null ? null : h - b },
    counts: {
      compared,
      fixed: count('fixed'),
      broke: count('broke'),
      answerChanged: count('answer_changed'),
      unchanged,
    },
    changes,
    onlyInBase: [...base]
      .sort((x, y) => x.caseIndex - y.caseIndex)
      .filter((r) => !headIds.has(r.caseId))
      .map((r) => r.caseId),
    onlyInHead: [...head]
      .sort((x, y) => x.caseIndex - y.caseIndex)
      .filter((r) => !before.has(r.caseId))
      .map((r) => r.caseId),
  };
}

/** Nearest-rank percentile of sorted values. */
function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

/**
 * One matrix per expected field whose schema property has an enum: expected value by answered
 * value, over the scored cases that expect it. An errored case has no answer, so it counts as
 * answered outside the enum, like a missing or unknown value.
 */
function confusionOf(suite: EvalSuite, results: readonly EvalResult[]): ConfusionMatrix[] {
  const props = suite.outputSchema['properties'];
  if (!isJsonObject(props)) return [];
  const byIndex = new Map(results.map((r) => [r.caseIndex, r]));
  const fields = new Set(suite.cases.flatMap((c) => Object.keys(c.expected)));
  const matrices: ConfusionMatrix[] = [];
  for (const field of [...fields].sort()) {
    const prop = Object.hasOwn(props, field) ? props[field] : undefined;
    const values = isJsonObject(prop) ? prop['enum'] : undefined;
    if (!Array.isArray(values)) continue;
    const enumLabels = values.map((v) => JSON.stringify(v));
    const labels: (string | null)[] = [...enumLabels, null];
    const counts = labels.map(() => labels.map(() => 0));
    const slot = (value: unknown): number => {
      const at = value === undefined ? -1 : enumLabels.indexOf(JSON.stringify(value));
      return at === -1 ? labels.length - 1 : at;
    };
    suite.cases.forEach((c, i) => {
      if (!Object.hasOwn(c.expected, field)) return;
      const result = byIndex.get(i);
      if (result === undefined) return;
      const answered = isJsonObject(result.output) ? result.output[field] : undefined;
      const row = counts[slot(c.expected[field])];
      const col = slot(answered);
      if (row !== undefined) row[col] = (row[col] ?? 0) + 1;
    });
    matrices.push({ field, labels, counts });
  }
  return matrices;
}

export function summarize(suite: EvalSuite, results: readonly EvalResult[]): EvalRunSummary {
  const passed = results.filter((r) => r.outcome === 'pass').length;
  const failed = results.filter((r) => r.outcome === 'fail').length;
  const errored = results.filter((r) => r.outcome === 'error').length;
  const latencies = results
    .map((r) => r.latencyMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  return {
    total: suite.cases.length,
    done: results.length,
    passed,
    failed,
    errored,
    passRate: results.length === 0 ? null : passed / results.length,
    confusion: confusionOf(suite, results),
    tokens: {
      prompt: results.reduce((n, r) => n + r.promptTokens, 0),
      completion: results.reduce((n, r) => n + r.completionTokens, 0),
    },
    // BigInt, so a long run's micro-dollars never lose a digit.
    costMicros: results.reduce((n, r) => n + BigInt(r.costMicros ?? '0'), 0n).toString(),
    unpriced: results.filter((r) => r.costMicros === null && r.latencyMs !== null).length,
    latencyMs:
      latencies.length === 0
        ? null
        : { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
  };
}

const badRoute = (path: 'body.route' | 'body.route_version', message: string): Result<never> =>
  fail('invalid_request', 'The eval run names a route it cannot call', [
    { code: 'invalid_request', path, message },
  ]);

/**
 * Checks a start's route at the gateway, before any transaction opens (REQ-500 part three,
 * D-1678): the route must be live, and a version picked must be one of its versions that isn't
 * the retirement itself. Null when the start names no route or the route checks out.
 */
async function routeRefusal(
  routes: Pick<AiRouteService, 'list' | 'history'> | undefined,
  workspaceId: string,
  spec: EvalRunStartSpec,
): Promise<Result<never> | null> {
  const { route, routeVersion } = spec;
  if (route === undefined) {
    return routeVersion === undefined
      ? null
      : badRoute('body.route_version', 'route_version needs a route');
  }
  if (routes === undefined) {
    return badRoute('body.route', 'routes need RELAY_AI_GATEWAY and RELAY_PROVIDER_CONNECTIONS on');
  }
  const listed = await routes.list(workspaceId);
  if (!listed.ok) return { ok: false, error: listed.error };
  if (!listed.value.some((r) => r.alias === route && !r.retired)) {
    return badRoute('body.route', `no live route named ${route} in this workspace`);
  }
  if (routeVersion === undefined) return null;
  const history = await routes.history(workspaceId, route);
  if (!history.ok) return { ok: false, error: history.error };
  if (!history.value.versions.some((v) => v.version === routeVersion && !v.retired)) {
    return badRoute(
      'body.route_version',
      `route ${route} has no version ${String(routeVersion)} to call`,
    );
  }
  return null;
}

export function createEvalRunService(deps: {
  readonly uow: UnitOfWork<EvalRunRepos>;
  /** `toEvalRunPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => PageKey | null;
  /** The gateway's routes; absent without RELAY_AI_GATEWAY and RELAY_PROVIDER_CONNECTIONS. */
  readonly routes?: Pick<AiRouteService, 'list' | 'history'>;
}): EvalRunService {
  return {
    async start(name, spec, workspaceId, source) {
      const { version, route, routeVersion } = spec;
      // A gateway call, so before the transaction: none is held open across the network.
      const refused = await routeRefusal(deps.routes, workspaceId, spec);
      if (refused !== null) return refused;
      return deps.uow.transaction(
        async ({ evalSuites, evalRuns, audit }): Promise<Result<EvalRun>> => {
          const suite =
            version === undefined
              ? await evalSuites.latest(name)
              : await evalSuites.version(name, version);
          if (suite === null) {
            return fail(
              'not_found',
              version === undefined
                ? `eval suite ${name} not found`
                : `eval suite ${name} has no version ${String(version)}`,
            );
          }
          await evalRuns.lock();
          if ((await evalRuns.countActive()) >= EVAL_RUN_ACTIVE_LIMIT) {
            return fail(
              'eval_run_limit_reached',
              `The workspace already has ${String(EVAL_RUN_ACTIVE_LIMIT)} eval runs queued or running`,
            );
          }
          const run = await evalRuns.insert(
            {
              id: `evr_${randomUUID()}`,
              suiteName: suite.name,
              suiteVersion: suite.version,
              // A routed run's model is the route's to pick.
              model: route === undefined ? suite.model : null,
              casesTotal: suite.caseCount,
              ...(route === undefined ? {} : { route }),
              ...(routeVersion === undefined ? {} : { routeVersion }),
            },
            source.actorId,
          );
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'eval_run_started',
            targetType: 'eval_run',
            targetId: run.id,
            summary: {
              suite: suite.name,
              version: suite.version,
              run_id: run.id,
              ...(route === undefined ? {} : { route, route_version: routeVersion ?? null }),
            },
          });
          return ok(run);
        },
      );
    },

    async list(suite, cursor) {
      let after: PageKey | undefined;
      if (cursor !== undefined) {
        const parts = decodePageCursor(EVAL_RUNS_LIST, 2, cursor);
        const key = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (key === null) return fail('invalid_request', 'cursor is not one this api issued');
        after = key;
      }
      return deps.uow.transaction(async ({ evalRuns }) => {
        const page = await evalRuns.listPage(RUNS_LISTED, suite, after);
        return ok({
          runs: page.runs,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(EVAL_RUNS_LIST, [page.next.createdAt, page.next.id]),
        });
      });
    },

    async get(id) {
      return deps.uow.transaction(
        async ({ evalSuites, evalRuns }): Promise<Result<EvalRunView>> => {
          const run = await evalRuns.get(id);
          if (run === null) return fail('not_found', `eval run ${id} not found`);
          const suite = await evalSuites.version(run.suiteName, run.suiteVersion);
          // The foreign key keeps a run's version, so a missing one is a broken database.
          if (suite === null) throw new Error(`eval run ${id} names a suite version that is gone`);
          const results = await evalRuns.results(id);
          return ok({ run, summary: summarize(suite, results), results });
        },
      );
    },

    async compare(id, against) {
      // Against itself every case would read unchanged, which looks like a real answer.
      if (against === id) {
        const message = 'against: must be another run, not the run being compared';
        return fail('invalid_request', message, [
          { code: 'invalid_request', path: 'querystring.against', message },
        ]);
      }
      return deps.uow.transaction(async ({ evalRuns }): Promise<Result<EvalRunComparison>> => {
        const head = await evalRuns.get(id);
        if (head === null) return fail('not_found', `eval run ${id} not found`);
        const base = await evalRuns.get(against);
        if (base === null) return fail('not_found', `eval run ${against} not found`);
        if (base.suiteName !== head.suiteName) {
          return fail(
            'eval_runs_not_comparable',
            `eval run ${against} is of suite ${base.suiteName}, not ${head.suiteName}`,
          );
        }
        const diff = compareResults(await evalRuns.results(against), await evalRuns.results(id));
        return ok({ base, head, ...diff });
      });
    },

    async schedule(name) {
      return deps.uow.transaction(async ({ evalSchedules }): Promise<Result<EvalScheduleRow>> => {
        const row = await evalSchedules.get(name);
        return row === null ? fail('not_found', `eval suite ${name} has no schedule`) : ok(row);
      });
    },

    async setSchedule(name, spec, source) {
      const zone = spec.timezone ?? 'UTC';
      const problem = checkCron(spec.cron, zone);
      if (problem !== null) {
        return fail('invalid_eval_schedule', problem.message, [
          { code: 'invalid_eval_schedule', path: problem.field, message: problem.message },
        ]);
      }
      const cron = spec.cron.trim();
      const timezone = canonicalTimeZone(zone);
      const paused = spec.paused === true;
      return deps.uow.transaction(
        async ({
          evalSuites,
          evalSchedules,
          audit,
        }): Promise<Result<{ readonly row: EvalScheduleRow; readonly created: boolean }>> => {
          if ((await evalSuites.latest(name)) === null) {
            return fail('not_found', `eval suite ${name} not found`);
          }
          // From the database clock; a paused schedule has no next occurrence until resumed.
          const upcoming = nextFireAfter(cron, timezone, await evalSchedules.now());
          // Refused paused too: resuming it would only ever save a schedule that never fires.
          if (upcoming === null) {
            const message = `cron "${cron}" never fires in ${timezone}`;
            return fail('invalid_eval_schedule', message, [
              { code: 'invalid_eval_schedule', path: 'cron', message },
            ]);
          }
          const next = paused ? null : upcoming;
          const saved = await evalSchedules.put(
            name,
            { cron, timezone, paused },
            next,
            source.actorId,
          );
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'eval_schedule_saved',
            targetType: 'eval_suite',
            targetId: name,
            summary: {
              suite: name,
              cron,
              timezone,
              paused,
              next_fire_at: next?.toISOString() ?? null,
            },
          });
          return ok(saved);
        },
      );
    },

    async removeSchedule(name, source) {
      return deps.uow.transaction(async ({ evalSchedules, audit }): Promise<Result<null>> => {
        if (!(await evalSchedules.remove(name))) {
          return fail('not_found', `eval suite ${name} has no schedule`);
        }
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'eval_schedule_removed',
          targetType: 'eval_suite',
          targetId: name,
          summary: { suite: name },
        });
        return ok(null);
      });
    },

    async cancel(id, source) {
      return deps.uow.transaction(async ({ evalRuns, audit }): Promise<Result<EvalRun>> => {
        const run = await evalRuns.cancel(id);
        if (run === null) {
          return (await evalRuns.get(id)) === null
            ? fail('not_found', `eval run ${id} not found`)
            : fail('eval_run_finished', `eval run ${id} has already finished`);
        }
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'eval_run_cancelled',
          targetType: 'eval_run',
          targetId: id,
          summary: { suite: run.suiteName, version: run.suiteVersion, run_id: id },
        });
        return ok(run);
      });
    },
  };
}

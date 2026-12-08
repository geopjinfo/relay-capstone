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
  UnitOfWork,
} from '@relay/db';
import { canonicalTimeZone, checkCron, nextFireAfter } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export type { EvalResult, EvalRun, EvalScheduleRow } from '@relay/db';

/** Runs a workspace may have queued or running at once, and runs one list shows. */
// EVAL_SUITE_LIMITS.activeRuns in the contract; the worker's schedule fire holds the same cap.
export const EVAL_RUN_ACTIVE_LIMIT = 3;
const RUNS_LISTED = 100;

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

export interface EvalRunView {
  readonly run: EvalRun;
  readonly summary: EvalRunSummary;
  readonly results: readonly EvalResult[];
}

/** Eval runs of a workspace's suites (REQ-283 part two, D-1672). */
export interface EvalRunService {
  start(name: string, version: number | undefined, source: AuditSource): Promise<Result<EvalRun>>;
  list(suite: string | undefined): Promise<Result<readonly EvalRun[]>>;
  get(id: string): Promise<Result<EvalRunView>>;
  cancel(id: string, source: AuditSource): Promise<Result<EvalRun>>;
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

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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
  if (!isObject(props)) return [];
  const byIndex = new Map(results.map((r) => [r.caseIndex, r]));
  const fields = new Set(suite.cases.flatMap((c) => Object.keys(c.expected)));
  const matrices: ConfusionMatrix[] = [];
  for (const field of [...fields].sort()) {
    const prop = Object.hasOwn(props, field) ? props[field] : undefined;
    const values = isObject(prop) ? prop['enum'] : undefined;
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
      const answered = isObject(result.output) ? result.output[field] : undefined;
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

export function createEvalRunService(deps: {
  readonly uow: UnitOfWork<EvalRunRepos>;
}): EvalRunService {
  return {
    async start(name, version, source) {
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
              model: suite.model,
              casesTotal: suite.caseCount,
            },
            source.actorId,
          );
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'eval_run_started',
            targetType: 'eval_run',
            targetId: run.id,
            summary: { suite: suite.name, version: suite.version, run_id: run.id },
          });
          return ok(run);
        },
      );
    },

    async list(suite) {
      return deps.uow.transaction(async ({ evalRuns }) =>
        ok(await evalRuns.list(RUNS_LISTED, suite)),
      );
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
          const next = paused ? null : nextFireAfter(cron, timezone, await evalSchedules.now());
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

import type {
  ErrorBody,
  EvalCaseResult,
  EvalRun as EvalRunBody,
  EvalCaseChange as EvalCaseChangeBody,
  EvalRunComparison as EvalRunComparisonBody,
  EvalRunDetail,
  EvalRunList,
  EvalRunStart,
  EvalSchedule,
  EvalScheduleSave,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  EvalCaseChange,
  EvalResult,
  EvalRun,
  EvalRunService,
  EvalScheduleRow,
} from '../services/eval-run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Eval runs (REQ-283 part two). */
export interface EvalRunController {
  start(
    name: string,
    body: EvalRunStart,
    workspaceId: string,
    source: AuditSource,
  ): Promise<HttpResult<EvalRunBody | ErrorBody>>;
  list(suite: string | undefined, cursor?: string): Promise<HttpResult<EvalRunList | ErrorBody>>;
  get(id: string): Promise<HttpResult<EvalRunDetail | ErrorBody>>;
  cancel(id: string, source: AuditSource): Promise<HttpResult<EvalRunBody | ErrorBody>>;
  compare(id: string, against: string): Promise<HttpResult<EvalRunComparisonBody | ErrorBody>>;
  schedule(name: string): Promise<HttpResult<EvalSchedule | ErrorBody>>;
  setSchedule(
    name: string,
    body: EvalScheduleSave,
    source: AuditSource,
  ): Promise<HttpResult<EvalSchedule | ErrorBody>>;
  removeSchedule(name: string, source: AuditSource): Promise<HttpResult<null | ErrorBody>>;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

const runOf = (r: EvalRun): EvalRunBody => ({
  id: r.id,
  suite: r.suiteName,
  suite_version: r.suiteVersion,
  model: r.model,
  state: r.state,
  cases_total: r.casesTotal,
  error:
    r.errorCode === null || r.errorMessage === null
      ? null
      : { code: r.errorCode, message: r.errorMessage },
  created_by: r.createdBy,
  created_at: r.createdAt.toISOString(),
  started_at: iso(r.startedAt),
  finished_at: iso(r.finishedAt),
  scheduled_for: iso(r.scheduledFor),
  route: r.route,
  route_version: r.routeVersion,
});

const sideOf = (r: EvalResult): EvalCaseChangeBody['base'] => ({
  outcome: r.outcome,
  output: r.output,
  mismatched: [...r.mismatched],
  error_code: r.errorCode,
});

const changeOf = (c: EvalCaseChange): EvalCaseChangeBody => ({
  case_id: c.caseId,
  change: c.change,
  base: sideOf(c.base),
  head: sideOf(c.head),
});

const scheduleOf = (s: EvalScheduleRow): EvalSchedule => ({
  suite: s.suiteName,
  cron: s.cron,
  timezone: s.timezone,
  paused: s.pausedAt !== null,
  next_fire_at: iso(s.nextFireAt),
  last_fired_at: iso(s.lastFiredAt),
  last_run_id: s.lastRunId,
  created_by: s.createdBy,
  updated_at: s.updatedAt.toISOString(),
});

const resultOf = (r: EvalResult): EvalCaseResult => ({
  case_id: r.caseId,
  outcome: r.outcome,
  output: r.output,
  mismatched: [...r.mismatched],
  error_code: r.errorCode,
  model: r.modelReturned,
  prompt_tokens: r.promptTokens,
  completion_tokens: r.completionTokens,
  cost_micros: r.costMicros,
  latency_ms: r.latencyMs,
});

export function createEvalRunController(service: EvalRunService): EvalRunController {
  return {
    async start(name, body, workspaceId, source) {
      const res = await service.start(
        name,
        { version: body.version, route: body.route, routeVersion: body.route_version },
        workspaceId,
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.startEvalRun, body: runOf(res.value) };
    },
    async list(suite, cursor) {
      const res = await service.list(suite, cursor);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listEvalRuns,
        body: { runs: res.value.runs.map(runOf), next_cursor: res.value.nextCursor },
      };
    },
    async get(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      const { run, summary: s, results } = res.value;
      return {
        status: SUCCESS_STATUS.getEvalRun,
        body: {
          ...runOf(run),
          summary: {
            total: s.total,
            done: s.done,
            passed: s.passed,
            failed: s.failed,
            errored: s.errored,
            pass_rate: s.passRate,
            confusion: s.confusion.map((m) => ({
              field: m.field,
              labels: [...m.labels],
              counts: m.counts.map((row) => [...row]),
            })),
            tokens: s.tokens,
            cost_micros: s.costMicros,
            unpriced: s.unpriced,
            latency_ms: s.latencyMs,
          },
          results: results.map(resultOf),
        },
      };
    },
    async compare(id, against) {
      const res = await service.compare(id, against);
      if (!res.ok) return toErrorResult(res.error);
      const c = res.value;
      return {
        status: SUCCESS_STATUS.compareEvalRuns,
        body: {
          base: runOf(c.base),
          head: runOf(c.head),
          pass_rate: c.passRate,
          counts: {
            compared: c.counts.compared,
            fixed: c.counts.fixed,
            broke: c.counts.broke,
            answer_changed: c.counts.answerChanged,
            unchanged: c.counts.unchanged,
          },
          changes: c.changes.map(changeOf),
          only_in_base: [...c.onlyInBase],
          only_in_head: [...c.onlyInHead],
        },
      };
    },
    async schedule(name) {
      const res = await service.schedule(name);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getEvalSchedule, body: scheduleOf(res.value) };
    },
    async setSchedule(name, body, source) {
      const res = await service.setSchedule(name, body, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: res.value.created
          ? SUCCESS_STATUS.createEvalSchedule
          : SUCCESS_STATUS.updateEvalSchedule,
        body: scheduleOf(res.value.row),
      };
    },
    async removeSchedule(name, source) {
      const res = await service.removeSchedule(name, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.deleteEvalSchedule, body: null };
    },
    async cancel(id, source) {
      const res = await service.cancel(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.cancelEvalRun, body: runOf(res.value) };
    },
  };
}

import type {
  ErrorBody,
  EvalCaseResult,
  EvalRun as EvalRunBody,
  EvalRunDetail,
  EvalRunList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { EvalResult, EvalRun, EvalRunService } from '../services/eval-run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Eval runs (REQ-283 part two). */
export interface EvalRunController {
  start(
    name: string,
    version: number | undefined,
    source: AuditSource,
  ): Promise<HttpResult<EvalRunBody | ErrorBody>>;
  list(suite: string | undefined): Promise<HttpResult<EvalRunList | ErrorBody>>;
  get(id: string): Promise<HttpResult<EvalRunDetail | ErrorBody>>;
  cancel(id: string, source: AuditSource): Promise<HttpResult<EvalRunBody | ErrorBody>>;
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
    async start(name, version, source) {
      const res = await service.start(name, version, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.startEvalRun, body: runOf(res.value) };
    },
    async list(suite) {
      const res = await service.list(suite);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listEvalRuns, body: { runs: res.value.map(runOf) } };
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
    async cancel(id, source) {
      const res = await service.cancel(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.cancelEvalRun, body: runOf(res.value) };
    },
  };
}

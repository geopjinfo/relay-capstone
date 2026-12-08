import type {
  ErrorBody,
  EvalSuite as EvalSuiteBody,
  EvalSuiteList,
  EvalSuiteSave,
  EvalSuiteSummary as EvalSuiteSummaryBody,
  EvalSuiteVersions,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { promptHash } from '../lib/prompt-hash.js';
import type {
  EvalSuite,
  EvalSuiteService,
  EvalSuiteSummary,
} from '../services/eval-suite-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** A workspace's eval suites (REQ-283). */
export interface EvalSuiteController {
  list(): Promise<HttpResult<EvalSuiteList | ErrorBody>>;
  latest(name: string): Promise<HttpResult<EvalSuiteBody | ErrorBody>>;
  version(name: string, version: number): Promise<HttpResult<EvalSuiteBody | ErrorBody>>;
  versions(name: string): Promise<HttpResult<EvalSuiteVersions | ErrorBody>>;
  save(
    name: string,
    body: EvalSuiteSave,
    source: AuditSource,
  ): Promise<HttpResult<EvalSuiteBody | ErrorBody>>;
}

const summaryOf = (s: EvalSuiteSummary): EvalSuiteSummaryBody => ({
  name: s.name,
  version: s.version,
  model: s.model,
  case_count: s.caseCount,
  created_by: s.createdBy,
  created_at: s.createdAt.toISOString(),
});

const suiteOf = (s: EvalSuite): EvalSuiteBody => ({
  ...summaryOf(s),
  prompt: s.prompt,
  prompt_sha256: promptHash(s.prompt),
  output_schema: { ...s.outputSchema },
  cases: s.cases.map((c) => ({ id: c.id, input: { ...c.input }, expected: { ...c.expected } })),
});

export function createEvalSuiteController(service: EvalSuiteService): EvalSuiteController {
  return {
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listEvalSuites, body: { suites: res.value.map(summaryOf) } };
    },
    async latest(name) {
      const res = await service.latest(name);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getEvalSuite, body: suiteOf(res.value) };
    },
    async version(name, version) {
      const res = await service.version(name, version);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getEvalSuite, body: suiteOf(res.value) };
    },
    async versions(name) {
      const res = await service.versions(name);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listEvalSuiteVersions,
        body: { versions: res.value.map(summaryOf) },
      };
    },
    async save(name, body, source) {
      const res = await service.save(
        name,
        body.expectedVersion,
        {
          prompt: body.prompt,
          outputSchema: body.output_schema,
          model: body.model,
          cases: body.cases,
        },
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: res.value.created
          ? SUCCESS_STATUS.saveEvalSuiteCreated
          : SUCCESS_STATUS.saveEvalSuiteUnchanged,
        body: suiteOf(res.value.suite),
      };
    },
  };
}

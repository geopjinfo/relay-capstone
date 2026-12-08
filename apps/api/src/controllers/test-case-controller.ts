import type {
  ErrorBody,
  TestCase,
  TestCaseList,
  TestCaseRunResponse,
  TestCaseWrite,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { Result } from '../services/result.js';
import type { TestCaseService, TestCaseView } from '../services/test-case-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

/** Saved workflow test cases (REQ-337). */
export interface TestCaseController {
  list(workflowId: string): Res<TestCaseList>;
  save(workflowId: string, name: string, body: TestCaseWrite, source: AuditSource): Res<TestCase>;
  remove(workflowId: string, name: string): Res<null>;
  run(workflowId: string, log: Logger): Res<TestCaseRunResponse>;
}

const toTestCase = (r: TestCaseView): TestCase => ({
  name: r.name,
  case: r.case,
  revision: r.revision,
  updated_at: r.updatedAt.toISOString(),
});

const answer = <T, B>(
  status: number,
  res: Result<T>,
  map: (v: T) => B,
): HttpResult<B | ErrorBody> =>
  res.ok ? { status, body: map(res.value) } : toErrorResult(res.error);

export function createTestCaseController(service: TestCaseService): TestCaseController {
  return {
    list: async (id) =>
      answer(SUCCESS_STATUS.listTestCases, await service.list(id), (rows) => ({
        test_cases: rows.map(toTestCase),
      })),
    save: async (id, name, body, source) =>
      answer(
        SUCCESS_STATUS.saveTestCase,
        await service.save(id, name, body.case, body.revision, source),
        toTestCase,
      ),
    remove: async (id, name) =>
      answer(SUCCESS_STATUS.deleteTestCase, await service.remove(id, name), () => null),
    run: async (id, log) =>
      answer(SUCCESS_STATUS.runTestCases, await service.run(id, log), ({ results }) => ({
        workflow_id: id,
        passed: results.filter((r) => r.status === 'passed').length,
        failed: results.filter((r) => r.status !== 'passed').length,
        results: [...results],
      })),
  };
}

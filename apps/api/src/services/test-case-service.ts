import {
  MAX_TEST_CASE_BYTES,
  MAX_TEST_CASES,
  SimulateRequest,
  TestCaseExpect,
  TestCaseFile,
  type TestCaseResult,
} from '@relay/contract';
import type { Repositories, TestCaseRow, UnitOfWork } from '@relay/db';
import type { Catalog, ExtensionCatalog } from '@relay/engine';
import { expectationMismatches, sendingNodeIds } from '@relay/sandbox';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';
import type { SandboxService } from './sandbox-service.js';

/** A saved case as served: the stored body parsed back into the case file. */
export interface TestCaseView {
  readonly name: string;
  readonly case: TestCaseFile;
  readonly revision: number;
  readonly updatedAt: Date;
}

// Stored through TestCaseFile; a row that no longer parses (a hand edit) reads as an empty case,
// and running it says why.
const toView = (r: TestCaseRow): TestCaseView => {
  const parsed = TestCaseFile.safeParse(r.body);
  return {
    name: r.name,
    case: parsed.success ? parsed.data : {},
    revision: r.revision,
    updatedAt: r.updatedAt,
  };
};

/** Saved workflow test cases (REQ-337): never read by the worker, the hooks or a run. */
export interface TestCaseService {
  list(workflowId: string): Promise<Result<TestCaseView[]>>;
  save(
    workflowId: string,
    name: string,
    body: TestCaseFile,
    revision: number | undefined,
    source: AuditSource,
  ): Promise<Result<TestCaseView>>;
  remove(workflowId: string, name: string): Promise<Result<null>>;
  /** Every saved case, simulated against the workflow's stored definition. */
  run(
    workflowId: string,
    log: Logger,
  ): Promise<Result<{ readonly results: readonly TestCaseResult[] }>>;
}

const workflowNotFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);
const writer = (s: AuditSource): string | null =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

/** A stored case, split into the simulate request's fixtures and the expectations. */
function caseParts(body: unknown): { fixtures: Record<string, unknown>; expect: unknown } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { fixtures: {}, expect: undefined };
  }
  const { expect, ...fixtures }: Record<string, unknown> = Object.fromEntries(Object.entries(body));
  return { fixtures, expect };
}

export function createTestCaseService(deps: {
  readonly uow: UnitOfWork<Pick<Repositories, 'workflows' | 'testCases'>>;
  readonly sandbox: SandboxService;
  readonly catalog: Catalog;
  readonly extension: ExtensionCatalog | null;
}): TestCaseService {
  const { uow } = deps;
  return {
    list: (workflowId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        return ok((await repos.testCases.list(workflowId)).map(toView));
      }),

    save: (workflowId, name, body, revision, source) => {
      // The route's body limit covers the request; this covers what is stored.
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_TEST_CASE_BYTES) {
        return Promise.resolve(
          fail<TestCaseView>(
            'payload_too_large',
            `A test case is at most ${String(MAX_TEST_CASE_BYTES / 1024)} KiB of JSON`,
          ),
        );
      }
      return uow.transaction(async (repos) => {
        // Locks the workflow row, so two creates can't both pass the cap.
        if ((await repos.workflows.getForUpdate(workflowId)) === null) {
          return workflowNotFound(workflowId);
        }
        const existing = await repos.testCases.list(workflowId);
        if (!existing.some((c) => c.name === name) && existing.length >= MAX_TEST_CASES) {
          return fail<TestCaseView>(
            'test_case_limit_reached',
            `A workflow keeps at most ${String(MAX_TEST_CASES)} test cases; delete one first`,
          );
        }
        const saved = await repos.testCases.save(workflowId, name, body, writer(source), revision);
        if (saved.kind === 'conflict') {
          return fail<TestCaseView>(
            'revision_conflict',
            saved.revision === null
              ? `Test case ${name} doesn't exist; send no revision to create it`
              : `Test case ${name} is at revision ${String(saved.revision)}; read it again`,
          );
        }
        return ok(toView(saved.row));
      });
    },

    remove: (workflowId, name) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        return (await repos.testCases.remove(workflowId, name))
          ? ok(null)
          : fail<null>('not_found', `Workflow ${workflowId} has no test case ${name}`);
      }),

    async run(workflowId, log) {
      // Read first, then simulate with no transaction open: each case runs in its own thread.
      const read = await uow.transaction(async (repos) => {
        const workflow = await repos.workflows.get(workflowId);
        if (workflow === null) return workflowNotFound<never>(workflowId);
        return ok({
          definition: workflow.definition,
          cases: await repos.testCases.list(workflowId),
        });
      });
      if (!read.ok) return read;
      const { definition, cases } = read.value;
      const sending = sendingNodeIds(definition, deps.catalog, deps.extension);
      const results: TestCaseResult[] = [];
      for (const c of cases) {
        const { fixtures, expect } = caseParts(c.body);
        const parsed = SimulateRequest.safeParse({ ...fixtures, definition });
        const expected = TestCaseExpect.optional().safeParse(expect);
        if (!parsed.success || !expected.success) {
          // Stored through TestCaseFile, so only a hand edit or a later schema change lands here.
          const issues = [
            ...(parsed.success ? [] : parsed.error.issues),
            ...(expected.success
              ? []
              : expected.error.issues.map((i) => ({ ...i, path: ['expect', ...i.path] }))),
          ];
          results.push({
            name: c.name,
            status: 'invalid',
            mismatches: issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
            end_status: null,
            steps_executed: 0,
          });
          continue;
        }
        const simulated = await deps.sandbox.simulate(parsed.data, log);
        if (!simulated.ok) {
          // A full simulator is the caller's to retry; a refused definition fails every case.
          if (simulated.error.code === 'rate_limited') return simulated;
          results.push({
            name: c.name,
            status: 'invalid',
            mismatches: [`${simulated.error.code}: ${simulated.error.message}`],
            end_status: null,
            steps_executed: 0,
          });
          continue;
        }
        const events = simulated.value;
        const end = events.at(-1);
        const mismatches = expectationMismatches(events, expected.data, sending);
        results.push({
          name: c.name,
          status: mismatches.length === 0 ? 'passed' : 'failed',
          mismatches,
          end_status: end?.type === 'end' ? end.status : null,
          steps_executed: end?.type === 'end' ? end.steps_executed : 0,
        });
      }
      return ok({ results });
    },
  };
}

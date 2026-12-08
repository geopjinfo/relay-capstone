import { readFile } from 'node:fs/promises';
import { SimulateRequest, TestCaseExpect } from '@relay/contract';
import { loadCatalog, type Catalog, type ValidateOptions } from '@relay/engine';
import {
  DEFAULT_STEP_CEILING,
  expectationMismatches,
  sendingNodeIds,
  simulateRequest,
  type SimulationEvent,
} from '@relay/sandbox';
import { packCatalogJson } from './embedded.js';
import { EXIT, isDefinition, jsonObject, printShapeIssues, type ExitCode } from './common.js';

export function packCatalog(): Catalog {
  return loadCatalog(packCatalogJson());
}

/**
 * Every optional v2 check on, as a production api with all features enabled would run them: a
 * definition that passes here may still be refused by a server with a feature off, which
 * `relay validate` and `relay deploy` ask the server about. The AI input guard stays off: the
 * simulator doesn't play a guard, so a guarded definition is refused rather than run unguarded.
 */
export const ALL_FEATURES: ValidateOptions = {
  secrets: true,
  webhookDedupe: true,
  workflowUsage: true,
  schedules: true,
  failureRouting: true,
  priority: true,
  enforcedLimits: ['timeout_seconds', 'max_ai_tokens'],
};

export function describeEvent(event: SimulationEvent): string {
  switch (event.type) {
    case 'step': {
      const why = event.error === undefined ? '' : ` ${event.error.code}`;
      const pinned = event.pinned === true ? ' (pinned)' : '';
      const attempt = event.attempt > 1 ? ` (attempt ${String(event.attempt)})` : '';
      return `step ${String(event.seq)} ${event.node_id} (${event.node_type}) ${event.status}${why}${attempt}${pinned}`;
    }
    case 'approval':
      return `approval ${event.node_id} ${event.decision}`;
    case 'end': {
      const at =
        event.status === 'stopped' && event.node_id !== undefined ? ` at ${event.node_id}` : '';
      const why = event.error === undefined ? '' : `: ${event.error.code}: ${event.error.message}`;
      return `end ${event.status}${at} after ${String(event.steps_executed)} steps${why}`;
    }
  }
}

/**
 * A fixtures file's problems, worded like the schema's, so a bad file is `invalid`, not usage.
 * A test case's `expect` (REQ-337) comes back on its own; the rest is the simulate request.
 */
export function fixtureProblems(
  text: string,
  opts: { readonly stopAfter: string | undefined },
): {
  readonly fixtures: Record<string, unknown>;
  readonly expect?: TestCaseExpect | undefined;
  readonly problems: readonly string[];
} {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { fixtures: {}, problems: ['(root): the fixtures file is not valid JSON'] };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { fixtures: {}, problems: ['(root): the fixtures file must be a JSON object'] };
  }
  const { expect: rawExpect, ...fixtures }: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const problems: string[] = [];
  let expect: TestCaseExpect | undefined;
  if (rawExpect !== undefined) {
    const parsed = TestCaseExpect.safeParse(rawExpect);
    if (parsed.success) expect = parsed.data;
    for (const issue of parsed.error?.issues ?? []) {
      problems.push(`${['expect', ...issue.path].join('.')}: ${issue.message}`);
    }
  }
  if ('definition' in fixtures) {
    problems.push('definition: comes from the definition file, not the fixtures');
  }
  const fileStop: unknown = fixtures['stop_after'];
  if (opts.stopAfter !== undefined && fileStop !== undefined && fileStop !== opts.stopAfter) {
    problems.push('stop_after: the fixtures and --stop-after name different nodes');
  }
  return { fixtures, ...(expect === undefined ? {} : { expect }), problems };
}

/** `relay test <file>` (REQ-502): the simulator (REQ-333) in this process, with no server. */
export async function testCommand(
  io: { readonly out: (line: string) => void; readonly err: (line: string) => void },
  file: string,
  opts: { readonly fixtures: string | undefined; readonly stopAfter: string | undefined },
  catalog: Catalog = packCatalog(),
): Promise<ExitCode> {
  const definition = jsonObject(await readFile(file, 'utf8'), file);
  if (!isDefinition(definition)) {
    printShapeIssues(definition, io.out);
    return EXIT.failed;
  }
  const { fixtures, expect, problems } =
    opts.fixtures === undefined
      ? { fixtures: {}, expect: undefined, problems: [] }
      : fixtureProblems(await readFile(opts.fixtures, 'utf8'), opts);
  if (problems.length > 0) {
    for (const p of problems) io.out(`error invalid_request: ${p}`);
    io.out('invalid');
    return EXIT.failed;
  }
  const parsed = SimulateRequest.safeParse({
    ...fixtures,
    definition,
    ...(opts.stopAfter === undefined ? {} : { stop_after: opts.stopAfter }),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const where = issue.path.join('.') || '(root)';
      io.out(`error invalid_request: ${where}: ${issue.message}`);
    }
    io.out('invalid');
    return EXIT.failed;
  }
  const result = await simulateRequest(catalog, parsed.data, {
    validation: ALL_FEATURES,
    stepCeiling: DEFAULT_STEP_CEILING,
    onEvent: (event) => {
      io.out(describeEvent(event));
    },
    // Local and the caller's own input, so the cause is worth showing in full.
    onError: (err) => {
      io.err(err instanceof Error ? (err.stack ?? err.message) : String(err));
    },
  });
  if (!result.ok) {
    const { refusal } = result;
    const details = refusal.details.length > 0 ? refusal.details : [refusal];
    for (const d of details) {
      io.out(`error ${d.code}${'path' in d && d.path !== '' ? ` ${d.path}` : ''}: ${d.message}`);
    }
    io.out('invalid');
    return EXIT.failed;
  }
  const mismatches = expectationMismatches(
    result.events,
    expect,
    sendingNodeIds(parsed.data.definition, catalog),
  );
  // Only a file that says what to expect gets the verdict lines; the end line says the rest.
  if (expect !== undefined) {
    for (const m of mismatches) io.out(`expected ${m}`);
    io.out(mismatches.length === 0 ? 'passed' : 'failed');
  }
  return mismatches.length === 0 ? EXIT.ok : EXIT.failed;
}

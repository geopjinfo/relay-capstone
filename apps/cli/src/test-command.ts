import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { SimulateRequest } from '@relay/contract';
import { loadCatalog, type Catalog, type ValidateOptions } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest, type SimulationEvent } from '@relay/sandbox';
import { EXIT, isDefinition, jsonObject, printShapeIssues, type ExitCode } from './common.js';

/** The pack catalog the api loads at start-up; the CLI sits three levels below the repo root. */
const PACK_CATALOG = new URL('../../../pack/data/node_catalog.json', import.meta.url);

export function packCatalog(): Catalog {
  const raw: unknown = JSON.parse(readFileSync(PACK_CATALOG, 'utf8'));
  return loadCatalog(raw);
}

/**
 * Every optional v2 check on, as a production api with all features enabled would run them: a
 * definition that passes here may still be refused by a server with a feature off, which
 * `relay validate` and `relay deploy` ask the server about.
 */
const ALL_FEATURES: ValidateOptions = {
  secrets: true,
  webhookDedupe: true,
  workflowUsage: true,
  schedules: true,
  failureRouting: true,
  priority: true,
  enforcedLimits: ['timeout_seconds', 'max_ai_tokens'],
};

function describeEvent(event: SimulationEvent): string {
  switch (event.type) {
    case 'step': {
      const why = event.error === undefined ? '' : ` ${event.error.code}`;
      const pinned = event.pinned === true ? ' (pinned)' : '';
      return `step ${String(event.seq)} ${event.node_id} (${event.node_type}) ${event.status}${why}${pinned}`;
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

/** `relay test <file>` (REQ-502): the simulator (REQ-333) in this process, with no server. */
export async function testCommand(
  io: { readonly out: (line: string) => void },
  file: string,
  opts: { readonly fixtures: string | undefined; readonly stopAfter: string | undefined },
  catalog: Catalog = packCatalog(),
): Promise<ExitCode> {
  const definition = jsonObject(await readFile(file, 'utf8'), file);
  if (!isDefinition(definition)) {
    printShapeIssues(definition, io.out);
    return EXIT.failed;
  }
  const fixtures =
    opts.fixtures === undefined
      ? {}
      : jsonObject(await readFile(opts.fixtures, 'utf8'), opts.fixtures);
  const parsed = SimulateRequest.safeParse({
    ...fixtures,
    definition,
    ...(opts.stopAfter === undefined ? {} : { stop_after: opts.stopAfter }),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const where = issue.path.join('.') || '(root)';
      const keys = 'keys' in issue ? ` ${issue.keys.join(', ')}` : '';
      io.out(`error invalid_request: ${where}: ${issue.message}${keys}`);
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
  const end = result.events.at(-1);
  const passed = end?.type === 'end' && (end.status === 'succeeded' || end.status === 'stopped');
  return passed ? EXIT.ok : EXIT.failed;
}

import type { RerunPreview } from '@relay/contract';
import type { StepRecord, UnitOfWork } from '@relay/db';
import { isNodeType, type Catalog, type NodeDef } from '@relay/engine';
import { fail, ok, type Result } from './result.js';
import type { RunRepositories } from './run-service.js';

type PreviewStep = Pick<
  StepRecord,
  'nodeId' | 'stepSeq' | 'status' | 'idempotencyKey' | 'carriedSend'
>;

/** Uses only the source snapshot and trace. A keyed send can have landed without a success row. */
export function deriveRerunPreview(
  nodes: readonly Pick<NodeDef, 'id' | 'type' | 'params'>[],
  steps: readonly PreviewStep[],
  catalog: Pick<Catalog, 'node'>,
): RerunPreview {
  const reached = new Set<string>();
  const alreadyHappened: RerunPreview['already_happened'] = [];
  const mayHaveHappened: RerunPreview['may_have_happened'] = [];
  for (const step of steps) {
    reached.add(step.nodeId);
    if (step.idempotencyKey === null && step.carriedSend !== true) continue;
    const send = { node_id: step.nodeId, step_seq: step.stepSeq };
    if (step.status === 'succeeded') alreadyHappened.push(send);
    else mayHaveHappened.push(send);
  }

  const couldHappen: RerunPreview['could_happen'] = [];
  const gates: RerunPreview['gates'] = [];
  for (const { id, type, params } of nodes) {
    if (type === 'approval') gates.push({ node_id: id, action: 'ask_again' });
    if (reached.has(id) || !isNodeType(type)) continue;
    // As in the planner, HTTP GET is a read. The catalog disallows templating the method.
    const sideEffect =
      type === 'http_request' ? params?.['method'] !== 'GET' : catalog.node(type).sideEffect;
    if (sideEffect) couldHappen.push({ node_id: id });
  }
  return {
    already_happened: alreadyHappened,
    may_have_happened: mayHaveHappened,
    could_happen: couldHappen,
    gates,
    may_repeat_up_to: alreadyHappened.length + mayHaveHappened.length,
    idempotency_key_format: '{run_id}:{step_seq}',
  };
}

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

export function createRerunPreviewService(
  uow: UnitOfWork<{
    runs: Pick<RunRepositories['runs'], 'load'>;
    steps: Pick<RunRepositories['steps'], 'listSummariesForRun'>;
  }>,
  catalog: Catalog,
): (runId: string) => Promise<Result<RerunPreview>> {
  return (runId) =>
    uow.transaction(async ({ runs, steps }) => {
      // Hold the source row against retention and erasure until the trace has been read.
      const run = await runs.load(runId, { keyShare: true });
      if (run === null) return fail('not_found', `Run ${runId} not found`);
      if (!FINISHED.has(run.status)) {
        return fail(
          'run_not_finished',
          `Run ${runId} is ${run.status}; only a finished run can be re-run`,
        );
      }
      const trace = await steps.listSummariesForRun(runId);
      return ok(deriveRerunPreview(run.snapshot.nodes, trace, catalog));
    });
}

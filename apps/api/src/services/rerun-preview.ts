import { stepIdempotency, type IdempotencySupport, type RerunPreview } from '@relay/contract';
import type { ConnectionRepository, StepRecord, UnitOfWork } from '@relay/db';
import { isNodeType, READ_METHODS, type Catalog, type NodeDef } from '@relay/engine';
import { fail, ok, type Result } from './result.js';
import type { RunRepositories } from './run-service.js';

type PreviewStep = Pick<
  StepRecord,
  'nodeId' | 'stepSeq' | 'status' | 'idempotencyKey' | 'carriedSend'
>;

/**
 * As in the planner: HTTP GET is a read, and so is a call_operation naming a read method
 * (REQ-494). Neither method can be templated. Other extension types aren't listed here.
 */
function sendsSideEffect(type: string, params: NodeDef['params'], catalog: Pick<Catalog, 'node'>) {
  if (type === 'call_operation') return !READ_METHODS.has(String(params?.['method']));
  if (!isNodeType(type)) return false;
  return type === 'http_request' ? params?.['method'] !== 'GET' : catalog.node(type).sideEffect;
}

/** Uses only the source snapshot and trace. A keyed send can have landed without a success row. */
export function deriveRerunPreview(
  nodes: readonly Pick<NodeDef, 'id' | 'type' | 'params'>[],
  steps: readonly PreviewStep[],
  catalog: Pick<Catalog, 'node'>,
  declared: ReadonlyMap<string, IdempotencySupport> = new Map(),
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
    if (reached.has(id)) continue;
    if (sendsSideEffect(type, params, catalog)) couldHappen.push({ node_id: id });
  }
  // REQ-482: the badge says how a target treats a repeat within one run; the lists say what a
  // re-run, under new keys, may send again.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const effects: RerunPreview['effects'] = [];
  const seen = new Set<string>();
  for (const { node_id } of [...alreadyHappened, ...mayHaveHappened, ...couldHappen]) {
    if (seen.has(node_id)) continue;
    seen.add(node_id);
    const node = byId.get(node_id);
    const badge =
      node === undefined
        ? null
        : stepIdempotency({ type: node.type, params: node.params }, declared);
    effects.push({ node_id, ...(badge ?? { support: 'unknown', source: 'default', by: null }) });
  }
  return {
    already_happened: alreadyHappened,
    may_have_happened: mayHaveHappened,
    could_happen: couldHappen,
    gates,
    may_repeat_up_to: alreadyHappened.length + mayHaveHappened.length,
    idempotency_key_format: '{run_id}:{step_seq}',
    effects,
    acknowledgement_required: effects.length > 0,
  };
}

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

export function createRerunPreviewService(
  uow: UnitOfWork<{
    runs: Pick<RunRepositories['runs'], 'load'>;
    steps: Pick<RunRepositories['steps'], 'listSummariesForRun'>;
  }>,
  catalog: Catalog,
  /** Connections' declared support (REQ-480); left out where connections are off. */
  declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>,
): (runId: string) => Promise<Result<RerunPreview>> {
  return async (runId) => {
    const declared = declarations === undefined ? new Map() : await declarations();
    return uow.transaction(async ({ runs, steps }) => {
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
      return ok(deriveRerunPreview(run.snapshot.nodes, trace, catalog, declared));
    });
  };
}

/** Each connection's current declaration, read in its own short transaction (REQ-480). */
export function connectionDeclarations(
  uow: UnitOfWork<{ connections: Pick<ConnectionRepository, 'list'> }>,
): () => Promise<ReadonlyMap<string, IdempotencySupport>> {
  return async () => {
    const res = await uow.transaction(async ({ connections }) =>
      ok(new Map((await connections.list()).map((c) => [c.name, c.idempotency]))),
    );
    if (!res.ok) throw new Error('reading connection declarations failed');
    return res.value;
  };
}

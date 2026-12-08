import type {
  CatalogNode,
  SimulateRequest,
  SimulationEvent,
  TestCaseExpect,
  TestCaseFile,
} from '@relay/contract';

/** A case's name is its file name under `relay/tests/<workflowId>/`, without `.json`. */
export const TEST_CASE_NAME = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The steps that count as sends, by the api's rule (REQ-337, REQ-344): a side-effect node,
 * except an `http_request` GET, which reads.
 */
export function sendingNodes(
  definition: SimulateRequest['definition'],
  catalog: readonly CatalogNode[],
): ReadonlySet<string> {
  const sideEffect = new Set(catalog.filter((n) => n.side_effect).map((n) => n.type));
  return new Set(
    definition.nodes
      .filter(
        (n) =>
          sideEffect.has(n.type) && !(n.type === 'http_request' && n.params?.['method'] === 'GET'),
      )
      .map((n) => n.id),
  );
}

/**
 * The test case a simulation would make (REQ-337): the fixtures it ran with, and an `expect`
 * that pins what it did, its end, the steps that succeeded and the sends it tried. Without the
 * catalog, sends are left out rather than guessed.
 */
export function caseFromRun(
  body: SimulateRequest,
  events: readonly SimulationEvent[],
  sending: ReadonlySet<string> | null,
): TestCaseFile {
  // A case never carries the definition: it runs against the workflow's stored one.
  const fixtures: Omit<SimulateRequest, 'definition'> = { ...body };
  Reflect.deleteProperty(fixtures, 'definition');
  const steps = events.flatMap((e) => (e.type === 'step' ? [e] : []));
  const end = events.at(-1);
  const expect: TestCaseExpect = {
    ...(end?.type === 'end' ? { status: end.status } : {}),
    path: steps.filter((s) => s.status === 'succeeded').map((s) => s.node_id),
  };
  if (sending !== null) {
    // A refused send fails its step; it was still tried.
    expect.sends = steps
      .filter((s) => (s.status === 'succeeded' || s.status === 'failed') && sending.has(s.node_id))
      .map((s) => s.node_id);
  }
  return { ...fixtures, expect };
}

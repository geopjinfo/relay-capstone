import type { TestCaseExpect } from '@relay/contract';
import { stepSpec, type Catalog, type ExtensionCatalog } from '@relay/engine';
import type { SimulationEvent } from './simulator.js';

interface DefinitionNodes {
  readonly nodes: readonly {
    readonly id: string;
    readonly type: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
  }[];
}

/**
 * The nodes whose steps count as sends (REQ-337, the template samples' rule from REQ-344): a
 * side-effect node, except an `http_request` GET, which reads.
 */
export function sendingNodeIds(
  definition: DefinitionNodes,
  catalog: Catalog,
  extension: ExtensionCatalog | null = null,
): ReadonlySet<string> {
  return new Set(
    definition.nodes
      .filter(
        (n) =>
          stepSpec(catalog, extension, n.type)?.sideEffect === true &&
          !(n.type === 'http_request' && n.params?.['method'] === 'GET'),
      )
      .map((n) => n.id),
  );
}

/** Whether `actual` holds every key of `wanted` with the same value; arrays compare whole. */
function contains(actual: unknown, wanted: unknown): boolean {
  if (typeof wanted !== 'object' || wanted === null || Array.isArray(wanted)) {
    return JSON.stringify(actual) === JSON.stringify(wanted);
  }
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false;
  return Object.entries(wanted).every(
    ([key, value]) => Object.hasOwn(actual, key) && contains(Reflect.get(actual, key), value),
  );
}

/** Lines stay short: a preview report caps each line, and a reader wants the start anyway. */
const SHOWN_IDS = 20;
const SHOWN_CHARS = 200;

function clip(text: string): string {
  return text.length <= SHOWN_CHARS ? text : `${text.slice(0, SHOWN_CHARS)}…`;
}

function list(ids: readonly string[]): string {
  if (ids.length === 0) return '(none)';
  const shown = ids.slice(0, SHOWN_IDS).map(clip).join(', ');
  return ids.length > SHOWN_IDS ? `${shown} and ${String(ids.length - SHOWN_IDS)} more` : shown;
}

/**
 * Why a simulated run doesn't do what its test case expects, one line per mismatch; empty when
 * it passes (REQ-337). Without `expect`, a run passes when it ends `succeeded` or `stopped`.
 */
export function expectationMismatches(
  events: readonly SimulationEvent[],
  expect: TestCaseExpect | undefined,
  sending: ReadonlySet<string>,
): string[] {
  const end = events.at(-1);
  const status = end?.type === 'end' ? end.status : 'no end';
  if (expect === undefined) {
    return status === 'succeeded' || status === 'stopped'
      ? []
      : [`status: expected succeeded or stopped, got ${status}`];
  }
  const steps = events.flatMap((e) => (e.type === 'step' ? [e] : []));
  const out: string[] = [];
  if (expect.status !== undefined && expect.status !== status) {
    out.push(`status: expected ${expect.status}, got ${status}`);
  }
  if (expect.path !== undefined) {
    const path = steps.filter((s) => s.status === 'succeeded').map((s) => s.node_id);
    if (JSON.stringify(path) !== JSON.stringify(expect.path)) {
      out.push(`path: expected ${list(expect.path)}, got ${list(path)}`);
    }
  }
  if (expect.sends !== undefined) {
    // A refused send fails its step; it was still tried.
    const sends = steps
      .filter((s) => (s.status === 'succeeded' || s.status === 'failed') && sending.has(s.node_id))
      .map((s) => s.node_id);
    if (JSON.stringify(sends) !== JSON.stringify(expect.sends)) {
      out.push(`sends: expected ${list(expect.sends)}, got ${list(sends)}`);
    }
  }
  for (const [nodeId, wanted] of Object.entries(expect.outputs ?? {})) {
    const last = steps.findLast((s) => s.node_id === nodeId && s.status === 'succeeded');
    if (last === undefined) {
      out.push(`outputs.${clip(nodeId)}: the node never succeeded`);
    } else if (!contains(last.output, wanted)) {
      out.push(`outputs.${clip(nodeId)}: expected it to contain ${clip(JSON.stringify(wanted))}`);
    }
  }
  return out;
}

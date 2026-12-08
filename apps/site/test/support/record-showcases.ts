import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TemplateManifest } from '@relay/contract';
import { loadCatalog } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest } from '@relay/sandbox';
import type {
  DemoEvent,
  DemoRun,
  Graph,
  GraphNode,
  Showcase,
  ShowcaseId,
} from '../../src/demo/model.js';

const repo = (path: string): string =>
  fileURLToPath(new URL(`../../../../${path}`, import.meta.url));

/** Where each tab's fixture lives, served next to the page. */
export const fixturePath = (id: ShowcaseId): string => repo(`apps/site/public/demo/${id}.json`);

type Body = Readonly<Record<string, unknown>>;
const text = (body: Body, key: string): string => {
  const value = body[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
};

interface TabSource {
  readonly template: string;
  readonly sample: string;
  readonly moment: Showcase['moment'];
  readonly trigger: (body: Body) => string;
  readonly injection?: { readonly sample: string; readonly trigger: (body: Body) => string };
}

/** Which recording each tab plays (REQ-508); the templates are REQ-507's showcases. */
export const TABS: Readonly<Record<ShowcaseId, TabSource>> = {
  refund: {
    template: 'wf_refund_once',
    sample: 'Refund approved',
    moment: 'restart',
    trigger: (b) =>
      `A refund request for order ${text(b, 'order_id')} ($${text(b, 'amount_usd')}) arrives on the webhook.`,
  },
  triage: {
    template: 'wf_triage_guarded',
    sample: 'Refund approved',
    moment: 'injection',
    trigger: (b) => `A support ticket on order ${text(b, 'order_id')} arrives on the webhook.`,
    injection: {
      sample: 'Try an injection',
      trigger: (b) => `A ticket arrives that says: "${text(b, 'message')}"`,
    },
  },
  incident: {
    template: 'wf_incident_rollback',
    sample: 'Rollback approved',
    moment: 'restart',
    trigger: (b) => `An alert arrives on the webhook: ${text(b, 'alert')}`,
  },
};

const LABELS: Readonly<Record<string, string>> = {
  ai: 'AI',
  approval: 'Approval',
  condition: 'Condition',
  order_action: 'Refund',
  http_request: 'HTTP request',
};

export function manifestOf(template: string): TemplateManifest {
  const raw: unknown = JSON.parse(
    readFileSync(repo(`templates/${template}/manifest.json`), 'utf8'),
  );
  return TemplateManifest.parse(raw);
}

/**
 * Lays the workflow out left to right: each node one column past the furthest node that leads
 * to it, rows in the order the walk finds them. Column 0 is the trigger card.
 */
export function layoutOf(manifest: TemplateManifest): Graph {
  const { nodes, entry } = manifest.definition;
  const targets = (id: string): string[] => {
    const n = nodes.find((x) => x.id === id);
    return n === undefined
      ? []
      : [n.next, n.on_true, n.on_false].flatMap((t) => (typeof t === 'string' ? [t] : []));
  };
  const column = new Map<string, number>([[entry, 1]]);
  const order: string[] = [entry];
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i] ?? '';
    for (const t of targets(id)) {
      column.set(t, Math.max(column.get(t) ?? 0, (column.get(id) ?? 0) + 1));
      if (!order.includes(t)) order.push(t);
    }
  }
  const rows = new Map<number, number>();
  const placed: GraphNode[] = order.map((id) => {
    const col = column.get(id) ?? 1;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    const node = nodes.find((x) => x.id === id);
    const type = node?.type ?? '';
    const channel = node?.params?.['channel'];
    return {
      id,
      label:
        type === 'notify' && typeof channel === 'string'
          ? `Notify: ${channel}`
          : (LABELS[type] ?? type),
      x: col * 170,
      y: row * 70,
    };
  });
  return {
    entry,
    nodes: placed,
    edges: order.flatMap((from) => targets(from).map((to) => ({ from, to }))),
  };
}

/** An AI answer's short fields, as "in_policy: yes"; long text stays out of the transcript. */
function noteOf(output: unknown): string | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const short = Object.entries(output).flatMap(([k, v]) =>
    typeof v === 'string' && v.length <= 20 ? [`${k}: ${v}`] : [],
  );
  return short.length === 0 ? undefined : short.join(', ');
}

async function recordRun(
  manifest: TemplateManifest,
  sampleName: string,
  trigger: (body: Body) => string,
): Promise<DemoRun> {
  const sample = manifest.samples.find((s) => s.name === sampleName);
  if (sample === undefined) throw new Error(`${manifest.id}: no sample "${sampleName}"`);
  const raw: unknown = JSON.parse(readFileSync(repo('pack/data/node_catalog.json'), 'utf8'));
  const result = await simulateRequest(
    loadCatalog(raw),
    { ...sample.fixtures, definition: manifest.definition },
    { validation: { aiInputGuard: true, secrets: true }, stepCeiling: DEFAULT_STEP_CEILING },
  );
  if (!result.ok) throw new Error(`${manifest.id}: simulation refused (${result.refusal.code})`);
  const types = new Map(manifest.definition.nodes.map((n) => [n.id, n.type]));
  return {
    trigger: trigger(sample.fixtures.trigger?.body ?? {}),
    events: result.events.map((event): DemoEvent => {
      switch (event.type) {
        case 'step': {
          const note = event.node_type === 'ai' ? noteOf(event.output) : undefined;
          return {
            kind: 'step',
            seq: event.seq,
            node: event.node_id,
            type: event.node_type,
            status: event.status,
            next: event.next ?? null,
            keys: event.sent.flatMap((sent) => sent.idempotencyKey ?? []),
            ...(note === undefined ? {} : { note }),
          };
        }
        case 'approval':
          return {
            kind: 'approval',
            node: event.node_id,
            decision: event.decision,
            guard: types.get(event.node_id) !== 'approval',
          };
        case 'end':
          return { kind: 'end', status: event.status, steps: event.steps_executed };
      }
    }),
  };
}

/**
 * Runs a showcase's sample on the real simulator, the same engine code the worker runs, and keeps
 * what the page needs: no clock, no bodies.
 */
export async function recordShowcase(id: ShowcaseId): Promise<Showcase> {
  const tab = TABS[id];
  const manifest = manifestOf(tab.template);
  const injection =
    tab.injection === undefined
      ? undefined
      : await recordRun(manifest, tab.injection.sample, tab.injection.trigger);
  return {
    id,
    template: tab.template,
    title: manifest.definition.name,
    moment: tab.moment,
    graph: layoutOf(manifest),
    run: await recordRun(manifest, tab.sample, tab.trigger),
    ...(injection === undefined ? {} : { injection }),
  };
}

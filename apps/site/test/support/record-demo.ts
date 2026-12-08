import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WorkflowDefinition } from '@relay/contract';
import { loadCatalogs } from '@relay/engine';
import { simulate } from '@relay/sandbox';
import type { DemoEvent, DemoRun } from '../../src/demo/model.js';

const repo = (path: string): string =>
  fileURLToPath(new URL(`../../../../${path}`, import.meta.url));

export const DEMO_TEMPLATE = 'wf_expense_approval';

interface Manifest {
  readonly definition: Record<string, unknown> & { readonly trigger: Record<string, unknown> };
  readonly body: { readonly amount_usd: number; readonly description: string } & Record<
    string,
    unknown
  >;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function manifest(): Manifest {
  const raw: unknown = JSON.parse(
    readFileSync(repo(`templates/${DEMO_TEMPLATE}/manifest.json`), 'utf8'),
  );
  if (!isRecord(raw) || !isRecord(raw['definition']) || !Array.isArray(raw['samples']))
    throw new Error(`${DEMO_TEMPLATE}: manifest has no definition or samples`);
  const definition = raw['definition'];
  const trigger = definition['trigger'];
  const sample: unknown = raw['samples'][0];
  const fixtures = isRecord(sample) ? sample['fixtures'] : undefined;
  const triggerFixture = isRecord(fixtures) ? fixtures['trigger'] : undefined;
  const body = isRecord(triggerFixture) ? triggerFixture['body'] : undefined;
  if (
    !isRecord(trigger) ||
    !isRecord(body) ||
    typeof body['amount_usd'] !== 'number' ||
    typeof body['description'] !== 'string'
  )
    throw new Error(`${DEMO_TEMPLATE}: the first sample has no amount and description`);
  return {
    definition: { ...definition, trigger },
    body: { ...body, amount_usd: body['amount_usd'], description: body['description'] },
  };
}

/** The template's definition, as the page draws it. */
export function demoDefinition(): WorkflowDefinition {
  const { definition } = manifest();
  // The manifest's secret is a placeholder; the simulator never checks it.
  return WorkflowDefinition.parse({
    ...definition,
    trigger: { ...definition.trigger, secret: 'x'.repeat(32) },
  });
}

/**
 * Runs the template's first sample on the real simulator, the same engine code the worker runs,
 * and keeps what the page needs: no clock, no bodies.
 */
export async function recordDemo(): Promise<DemoRun> {
  const raw: unknown = JSON.parse(readFileSync(repo('pack/data/node_catalog.json'), 'utf8'));
  const { body } = manifest();
  const events = await simulate(loadCatalogs(raw, { extension: false }).pack, {
    definition: demoDefinition(),
    triggerBody: body,
  });
  return {
    template: DEMO_TEMPLATE,
    trigger: { amount_usd: body.amount_usd, description: body.description },
    events: events.map((event): DemoEvent => {
      switch (event.type) {
        case 'step':
          return {
            kind: 'step',
            seq: event.seq,
            node: event.node_id,
            type: event.node_type,
            status: event.status,
            next: event.next ?? null,
            keys: event.sent.flatMap((sent) => sent.idempotencyKey ?? []),
          };
        case 'approval':
          return { kind: 'approval', node: event.node_id, decision: event.decision };
        case 'end':
          return { kind: 'end', status: event.status, steps: event.steps_executed };
      }
    }),
  };
}

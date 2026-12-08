import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { addCheckFirst, WorkflowDefinition as DefinitionSchema } from '@relay/contract';
import { loadCatalog, validateDefinition } from '@relay/engine';
import { simulate, type SimulationEvent } from '../../src/simulator.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

const plain = DefinitionSchema.parse({
  id: 'wf_note',
  name: 'Add a note once',
  trigger: { type: 'manual' },
  entry: 'add_note',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'add_note',
      type: 'http_request',
      params: {
        method: 'POST',
        url: 'https://crm.example.test/notes',
        body: { ref: '{{trigger.body.order_id}}' },
      },
      next: 'tell',
    },
    {
      id: 'tell',
      type: 'notify',
      params: { channel: 'chat', to: '#ops', message: 'done' },
      next: null,
    },
  ],
});

const stepsOf = (events: readonly SimulationEvent[]) =>
  events.flatMap((e) => (e.type === 'step' ? [[e.node_id, e.status]] : []));

describe('check-before-send on the engine (REQ-481)', () => {
  const compiled = addCheckFirst(plain, 'add_note', {
    url: 'https://crm.example.test/notes?ref={{trigger.body.order_id}}',
    field: 'body.count',
    op: 'equals',
    value: '0',
  });
  if (!compiled.ok) throw new Error(compiled.reason);
  const definition = DefinitionSchema.parse(compiled.definition);

  it('REQ-481: the compiled pattern is ordinary nodes that publish accepts', () => {
    const checked = validateDefinition(definition, catalog);
    expect(checked.ok).toBe(true);
  });

  it('REQ-481: the send runs when the lookup finds nothing and is skipped when it finds one', async () => {
    const run = (count: number) =>
      simulate(catalog, {
        definition,
        triggerBody: { order_id: 'ord_7' },
        http: { add_note_lookup: { status: 200, body: { count } } },
      });
    expect(stepsOf(await run(0))).toEqual([
      ['add_note_lookup', 'succeeded'],
      ['add_note_check', 'succeeded'],
      ['add_note', 'succeeded'],
      ['tell', 'succeeded'],
    ]);
    // Already there: straight to what came after the send.
    expect(stepsOf(await run(1))).toEqual([
      ['add_note_lookup', 'succeeded'],
      ['add_note_check', 'succeeded'],
      ['tell', 'succeeded'],
    ]);
  });
});

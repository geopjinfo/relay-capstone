// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, render, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as narrate from '@relay/contract/narrate';
import type { WorkflowDefinition } from '@relay/contract';
import { StepsList } from '../../src/builder/steps-list.js';
import { definitionOf } from '../support/definitions.js';

// Counts the row sentences drawn, so a test can see how many rows a key press redraws.
vi.mock('@relay/contract/narrate', async (load) => {
  const real = await load<typeof narrate>();
  return { ...real, stepSentence: vi.fn(real.stepSentence) };
});

const LARGE = 200;
const chain = (): WorkflowDefinition =>
  definitionOf(
    Array.from({ length: LARGE }, (_, i) => [
      `s${String(i + 1)}`,
      'notify',
      i + 1 < LARGE ? `s${String(i + 2)}` : null,
    ]),
  );

const typed = (def: WorkflowDefinition, id: string, text: string): WorkflowDefinition => ({
  ...def,
  nodes: def.nodes.map((n) => (n.id === id ? { ...n, params: { ...n.params, message: text } } : n)),
});

// The editor keeps these the same between key presses (memoised from the catalog).
const NAMES = {};
const TYPE_NAMES = {};

function list(definition: WorkflowDefinition, onAdd: (edge: unknown) => void) {
  return (
    <StepsList
      definition={definition}
      names={NAMES}
      typeNames={TYPE_NAMES}
      trigger="Webhook"
      selected={new Set(['s200'])}
      onSelect={() => undefined}
      onAdd={onAdd}
      onDelete={() => undefined}
    />
  );
}

describe('Steps list on a large flow (REQ-326)', () => {
  it('REQ-326: a key press in one step of 200 redraws that row alone, and its buttons call the newest handler', () => {
    const sentence = vi.mocked(narrate.stepSentence);
    const first = chain();
    const view = render(list(first, () => undefined));
    expect(sentence).toHaveBeenCalledTimes(LARGE);

    sentence.mockClear();
    const added: unknown[] = [];
    // The editor passes a new handler on every render, as it does today.
    view.rerender(
      list(typed(first, 's200', 'Step s200 t'), (edge) => {
        added.push(edge);
      }),
    );
    expect(sentence).toHaveBeenCalledTimes(1);
    expect(sentence.mock.calls[0]?.[0]).toMatchObject({ id: 's200' });

    fireEvent.click(within(view.container).getByRole('button', { name: 'Add step after s3' }));
    expect(added).toEqual([{ from: 's3', port: 'next' }]);
  });

  it('REQ-326: a new link redraws the rows whose way out changed', () => {
    const sentence = vi.mocked(narrate.stepSentence);
    const first = chain();
    const view = render(list(first, () => undefined));
    sentence.mockClear();
    const relinked = {
      ...first,
      nodes: first.nodes.map((n) => (n.id === 's10' ? { ...n, next: 's12' } : n)),
    };
    view.rerender(list(relinked, () => undefined));
    // s10 changed; s11 now never runs, so it moves under Never runs with s12 onwards unchanged.
    expect(sentence.mock.calls.map(([n]) => n.id)).toContain('s10');
    expect(within(view.container).getByRole('heading', { name: 'Never runs' })).toBeDefined();
  });
});

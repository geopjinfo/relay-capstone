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

function list(
  definition: WorkflowDefinition,
  onAdd: (edge: unknown) => void,
  more: { names?: Readonly<Record<string, string>>; selected?: readonly string[] } = {},
) {
  return (
    <StepsList
      definition={definition}
      names={more.names ?? NAMES}
      typeNames={TYPE_NAMES}
      trigger="Webhook"
      selected={new Set(more.selected ?? ['s200'])}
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

  it('REQ-326: a new selection or a new name still redraws the rows it touches', () => {
    const def = chain();
    const view = render(list(def, () => undefined));
    const rowOf = (id: string) => {
      const found = [...view.container.querySelectorAll<HTMLElement>('[data-step-row]')].find(
        (b) => b.querySelector('code')?.textContent === id,
      );
      if (found === undefined) throw new Error(`no row ${id}`);
      return found;
    };
    expect(rowOf('s200').getAttribute('aria-pressed')).toBe('true');
    view.rerender(list(def, () => undefined, { selected: ['s7'] }));
    expect(rowOf('s200').getAttribute('aria-pressed')).toBe('false');
    expect(rowOf('s7').getAttribute('aria-pressed')).toBe('true');
    view.rerender(list(def, () => undefined, { selected: ['s7'], names: { s7: 'Refund' } }));
    expect(within(rowOf('s7')).getByText('Refund')).toBeDefined();
    expect(within(rowOf('s8')).queryByText('Refund')).toBeNull();
  });

  it('REQ-326: a step that comes to repeat an id shows the warning on its own row, and loses it when renamed back', () => {
    const def = chain();
    const view = render(list(def, () => undefined));
    const warnings = () =>
      [...view.container.querySelectorAll('li')].filter((li) =>
        li.textContent.includes('repeats an id another step has'),
      );
    expect(warnings()).toHaveLength(0);
    const repeated = {
      ...def,
      nodes: def.nodes.map((n) => (n.id === 's200' ? { ...n, id: 's7' } : n)),
    };
    view.rerender(list(repeated, () => undefined));
    expect(warnings().map((li) => li.querySelector('code')?.textContent)).toEqual(['s7']);
    // The first s7 keeps its ordinary row; only the later copy is refused.
    expect(view.container.querySelectorAll('[data-step-row]')).toHaveLength(LARGE - 1);
    view.rerender(list(def, () => undefined));
    expect(warnings()).toHaveLength(0);
    expect(view.container.querySelectorAll('[data-step-row]')).toHaveLength(LARGE);
  });
});

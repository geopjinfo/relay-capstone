// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { withTemplates, type TemplateCard } from '../../plugins/template-cards.js';
import { mountTemplateFilter } from '../../src/templates/filter.js';

// jsdom can't read the templates folder, so the cards here are made by hand.
const card = (id: string, team: TemplateCard['team']): TemplateCard => ({
  id,
  team,
  html: `<li class="template-card" data-team="${team}"><h3>${id}</h3></li>`,
});
const CARDS = [
  card('a', 'finance'),
  card('b', 'finance'),
  card('c', 'support'),
  card('d', 'ops'),
  card('e', 'it'),
];

function mount(): HTMLElement {
  const page = withTemplates(
    '<section id="templates"><!-- template-showcase:start --><!-- template-showcase:end --></section>',
    CARDS,
  );
  document.body.innerHTML = page;
  const root = document.getElementById('templates');
  if (root === null) throw new Error('no section');
  mountTemplateFilter(root);
  return root;
}

const visible = (root: HTMLElement): string[] =>
  [...root.querySelectorAll<HTMLElement>('.template-card')]
    .filter((c) => !c.hidden)
    .map((c) => c.dataset['team'] ?? '');

const button = (root: HTMLElement, name: RegExp): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].find((b) => name.test(b.textContent));
  if (found === undefined) throw new Error(`no button ${String(name)}`);
  return found;
};

describe('template showcase filter (REQ-395)', () => {
  it('REQ-395: without the script the filter stays hidden and every card shows', () => {
    document.body.innerHTML = withTemplates(
      '<section id="templates"><!-- template-showcase:start --><!-- template-showcase:end --></section>',
      CARDS,
    );
    const group = document.querySelector<HTMLElement>('.template-filter');
    expect(group?.hidden).toBe(true);
    expect(document.querySelectorAll('.template-card[hidden]')).toHaveLength(0);
  });

  it('REQ-395: a team button shows only that team’s cards, says how many, and All brings back the rest', () => {
    const root = mount();
    const group = root.querySelector<HTMLElement>('.template-filter');
    expect(group?.hidden).toBe(false);
    expect(group?.getAttribute('role')).toBe('group');
    const all = visible(root).length;
    const finance = button(root, /^Finance \(\d+\)$/);
    finance.click();
    expect(new Set(visible(root))).toEqual(new Set(['finance']));
    expect(finance.getAttribute('aria-pressed')).toBe('true');
    expect(button(root, /^All/).getAttribute('aria-pressed')).toBe('false');
    expect(visible(root)).toHaveLength(2);
    expect(finance.textContent).toBe('Finance (2)');
    expect(root.querySelector('.template-status')?.textContent).toBe(
      'Showing 2 templates for Finance.',
    );
    button(root, /^IT/).click();
    expect(root.querySelector('.template-status')?.textContent).toBe('Showing 1 template for IT.');
    button(root, /^All/).click();
    expect(visible(root)).toHaveLength(all);
    expect(root.querySelector('.template-status')?.textContent).toBe(
      `Showing all ${String(all)} templates.`,
    );
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    // An empty live line would only take space above the grid.
    expect(document.querySelector<HTMLElement>('.template-status')?.hidden).toBe(true);
    expect(document.querySelectorAll('.template-card[hidden]')).toHaveLength(0);
  });

  it('REQ-395: a team button shows only that team’s cards, says how many, and All brings back the rest', () => {
    const root = mount();
    const group = root.querySelector<HTMLElement>('.template-filter');
    expect(group?.hidden).toBe(false);
    expect(group?.getAttribute('role')).toBe('group');
    expect(root.querySelector<HTMLElement>('.template-status')?.hidden).toBe(false);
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
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-395: pressing the pressed button again says the count again', () => {
    vi.useFakeTimers();
    const root = mount();
    const status = (): string | undefined => root.querySelector('.template-status')?.textContent;
    const finance = button(root, /^Finance/);
    finance.click();
    expect(status()).toBe('Showing 2 templates for Finance.');
    finance.click();
    // The line empties and refills, so a screen reader hears a change to read out.
    expect(status()).toBe('');
    vi.runAllTimers();
    expect(status()).toBe('Showing 2 templates for Finance.');
  });

  it('REQ-395: a different button pressed before the line refills wins', () => {
    vi.useFakeTimers();
    const root = mount();
    const finance = button(root, /^Finance/);
    finance.click();
    finance.click();
    button(root, /^IT/).click();
    vi.runAllTimers();
    expect(root.querySelector('.template-status')?.textContent).toBe('Showing 1 template for IT.');
  });
});

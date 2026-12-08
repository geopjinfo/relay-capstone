// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEAT_MS, mountDemo } from '../../src/demo/demo.js';

// jsdom can't read files by import.meta.url, so find the page from the repo root.
const html = readFileSync(join(process.cwd(), 'apps/site/index.html'), 'utf8');
const section = /<section class="demo"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

let stop: () => void = () => undefined;

function mount(): HTMLElement {
  document.body.innerHTML = section;
  const root = document.getElementById('demo');
  if (root === null) throw new Error('demo section missing');
  stop = mountDemo(root);
  return root;
}

const lines = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('[data-demo="transcript"] li')].map((li) => li.textContent);
const button = (root: HTMLElement, name: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === name);
  if (found === undefined) throw new Error(`no ${name} button`);
  return found;
};
const nodeState = (root: HTMLElement, node: string): string | undefined =>
  root.querySelector<SVGGElement>(`[data-node="${node}"]`)?.dataset['state'];

beforeEach(() => {
  vi.useFakeTimers();
  // Reduced motion: the player still steps, it just doesn't animate.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query }));
});

afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('live run demo player (REQ-392)', () => {
  it('REQ-392: without the script the page reads as the finished run; with it, playback starts empty', () => {
    expect(section).toContain('data-demo="controls" hidden');
    expect([...section.matchAll(/<li>/g)]).toHaveLength(9);
    const root = mount();
    expect(root.querySelector<HTMLElement>('[data-demo="controls"]')?.hidden).toBe(false);
    expect(lines(root)).toEqual([]);
    expect(nodeState(root, 'is_large')).toBe('idle');
    expect(nodeState(root, 'auto_ok')).toBe('skipped');
    expect(root.querySelector('[data-demo="status"]')?.textContent).toBe('Paused');
    expect(button(root, 'Restart worker').getAttribute('aria-disabled')).toBe('true');
  });

  it('REQ-392: Play steps through the run, Pause holds it, and the end offers Replay', () => {
    const root = mount();
    button(root, 'Play').click();
    expect(root.querySelector('[data-demo="status"]')?.textContent).toBe('Live');
    vi.advanceTimersByTime(BEAT_MS * 3);
    expect(lines(root)).toHaveLength(3);
    expect(nodeState(root, 'is_large')).toBe('done');
    button(root, 'Pause').click();
    vi.advanceTimersByTime(BEAT_MS * 5);
    expect(lines(root)).toHaveLength(3);
    button(root, 'Play').click();
    vi.advanceTimersByTime(BEAT_MS);
    expect(nodeState(root, 'finance_gate')).toBe('waiting');
    vi.advanceTimersByTime(BEAT_MS * 20);
    expect(lines(root).at(-1)).toBe('The run succeeded after 3 steps.');
    expect(nodeState(root, 'approved_notice')).toBe('done');
    expect(root.querySelector('[data-demo="status"]')?.textContent).toBe('Finished');
    button(root, 'Replay').click();
    expect(lines(root)).toEqual([]);
    expect(nodeState(root, 'approved_notice')).toBe('idle');
  });

  it('REQ-392: Restart worker picks the run up at step 3 and says nothing was sent twice', () => {
    const root = mount();
    const restart = button(root, 'Restart worker');
    button(root, 'Play').click();
    // To "Step 3, approved_notice starts."
    vi.advanceTimersByTime(BEAT_MS * 7);
    expect(lines(root).at(-1)).toBe('Step 3, approved_notice starts.');
    expect(restart.getAttribute('aria-disabled')).toBe('false');
    restart.click();
    expect(lines(root).slice(-2)).toEqual([
      'The worker stops mid-run. Its lease runs out, and nothing is lost: every finished step is in Postgres.',
      'Another worker claims the run and picks up at step 3, from the last checkpoint.',
    ]);
    expect(nodeState(root, 'approved_notice')).toBe('idle');
    expect(restart.getAttribute('aria-disabled')).toBe('true');
    restart.click();
    vi.advanceTimersByTime(BEAT_MS * 10);
    expect(lines(root).at(-1)).toMatch(/^Nothing was sent twice/);
    expect(lines(root).filter((l) => l === 'Step 3, approved_notice starts.')).toHaveLength(2);
  });
});

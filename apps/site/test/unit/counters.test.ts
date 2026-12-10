// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COUNT_MS, mountCounters, type CountHost } from '../../src/counters/count-up.js';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const html = read('../../index.html');
const measured = /<section class="measured"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

/** A host whose viewport and frames the test drives by hand. */
function fakeHost(reduced: boolean) {
  let seen: (el: HTMLElement) => void = () => undefined;
  const observed = new Set<HTMLElement>();
  let frames: ((now: number) => void)[] = [];
  const host: CountHost = {
    reduced: () => reduced,
    watch: (els, onSeen) => {
      seen = onSeen;
      for (const el of els) observed.add(el);
      return () => {
        observed.clear();
      };
    },
    frame: (cb) => frames.push(cb),
    cancel: () => undefined,
  };
  return {
    host,
    observed,
    show: (el: HTMLElement) => {
      observed.delete(el);
      seen(el);
    },
    frame: (now: number) => {
      const run = frames;
      frames = [];
      for (const cb of run) cb(now);
    },
  };
}

function mount(): HTMLElement {
  document.body.innerHTML =
    '<section class="measured"><p class="measured-figure">0 duplicates in <span class="count" data-count="19726">19,726</span> runs</p></section>';
  const el = document.querySelector<HTMLElement>('.count');
  if (el === null) throw new Error('no count');
  return el;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('measured numbers count up (REQ-399)', () => {
  it('REQ-399: every whole number of 10 or more in a measured figure counts, and only those', () => {
    const figures = [...measured.matchAll(/<p class="measured-figure">([\s\S]*?)<\/p>/g)].map(
      (m) => m[1] ?? '',
    );
    expect(figures.length).toBeGreaterThan(0);
    for (const figure of figures) {
      for (const m of figure.matchAll(/<span class="count" data-count="(\d+)">([\d,]+)<\/span>/g)) {
        // The count lands on exactly the number the page states.
        expect(Number(m[2]?.replace(/,/g, ''))).toBe(Number(m[1]));
      }
      const bare = figure.replace(/<span class="count"[^>]*>[\d,]+<\/span>/g, '');
      for (const n of bare.match(/(?<![\d.,])\d[\d,]*(?![\d,]|\.\d)/g) ?? []) {
        expect(Number(n.replace(/,/g, '')), figure).toBeLessThan(10);
      }
    }
    expect(html.match(/data-count=/g)?.length).toBe(measured.match(/data-count=/g)?.length);
  });

  it('REQ-399: a number counts once, in an aria-hidden copy over the real figure, then leaves it as written', () => {
    const el = mount();
    const fake = fakeHost(false);
    mountCounters(document, fake.host);
    expect(fake.observed.has(el)).toBe(true);
    fake.show(el);
    const shown = el.querySelector('.count-shown');
    expect(shown?.getAttribute('aria-hidden')).toBe('true');
    expect(el.classList.contains('counting')).toBe(true);
    // The figure a reader or a screen reader gets never changes.
    expect(el.firstChild?.textContent).toBe('19,726');
    fake.frame(1_000);
    fake.frame(1_000 + COUNT_MS / 2);
    const middle = Number(shown?.textContent.replace(/,/g, ''));
    expect(middle).toBeGreaterThan(0);
    expect(middle).toBeLessThan(19_726);
    fake.frame(1_000 + COUNT_MS);
    expect(el.querySelector('.count-shown')).toBeNull();
    expect(el.classList.contains('counting')).toBe(false);
    expect(el.textContent).toBe('19,726');
  });

  it('REQ-399: under reduced motion nothing counts', () => {
    const el = mount();
    const fake = fakeHost(true);
    mountCounters(document, fake.host);
    expect(fake.observed.size).toBe(0);
    expect(el.querySelector('.count-shown')).toBeNull();
  });

  it('REQ-399: the copy is hidden in forced colours, where the transparent figure is painted', () => {
    const css = read('../../src/site.css');
    expect(css).toMatch(/\.count\.counting \{\s*color: transparent;/);
    expect(css).toMatch(/@media \(forced-colors: active\) \{\s*\.count-shown \{\s*display: none;/);
  });
});

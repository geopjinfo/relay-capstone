import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Each file's first render of a lazy page suspends once, and React holds that reveal ~300 ms;
// with cold code on top it took 0.8 s idle and 1.1 to 1.5 s with every core busy, past the 1 s
// default wait. The same slowdown pushed the longest keyboard-and-axe tests past 5 s (D-1552).
configure({ asyncUtilTimeout: 3_000 });
vi.setConfig({ testTimeout: 10_000 });

// jsdom has no scrolling; the router scrolls a new page to the top or its anchor (REQ-243).
window.scrollTo = () => undefined;
Element.prototype.scrollIntoView = () => undefined;

// jsdom has neither; React Flow (the graph view, REQ-249) needs both to mount.
class ResizeObserverStub implements ResizeObserver {
  private pending: Element[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {}
  // Later, like a real observer: React Flow's root effect, which the first measure needs, runs
  // after the node effects that call observe. One callback per tick for everything observed
  // in it, as a browser does per frame; one per card let a fit run on half-measured cards.
  observe(target: Element): void {
    this.pending.push(target);
    if (this.pending.length > 1) return;
    setTimeout(() => {
      const targets = this.pending;
      this.pending = [];
      this.callback(
        targets.map((t) => ({
          target: t,
          contentRect: new DOMRectReadOnly(0, 0, 800, 400),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        })),
        this,
      );
    }, 0);
  }
  unobserve(): void {}
  disconnect(): void {}
}

// React Flow reads only m22, the zoom, from the viewport's transform.
class DOMMatrixReadOnlyStub {
  readonly m22: number;
  constructor(transform?: string) {
    const scale = /scale\(([\d.]+)\)/.exec(transform ?? '')?.[1];
    this.m22 = scale === undefined ? 1 : Number(scale);
  }
}
Object.defineProperty(globalThis, 'ResizeObserver', {
  value: ResizeObserverStub,
  configurable: true,
});
Object.defineProperty(globalThis, 'DOMMatrixReadOnly', {
  value: DOMMatrixReadOnlyStub,
  configurable: true,
});

// jsdom has no Web Locks. Tests that exercise SSE can act as the only requesting tab.
export function allowRunEventStream(): void {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: LockOptions, hold: () => Promise<void>) => hold(),
    },
  });
}

// Vitest runs without globals here, so Testing Library can't register its own cleanup.
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, 'locks');
  window.sessionStorage.clear();
  window.location.hash = '';
});

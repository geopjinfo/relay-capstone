import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// jsdom has no scrolling; the router scrolls a new page to the top or its anchor (REQ-243).
window.scrollTo = () => undefined;
Element.prototype.scrollIntoView = () => undefined;

// jsdom has neither; React Flow (the graph view, REQ-249) needs both to mount.
class ResizeObserverStub implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  // Later, like a real observer: React Flow's root effect, which the first measure needs, runs
  // after the node effects that call observe.
  observe(target: Element): void {
    const entry: ResizeObserverEntry = {
      target,
      contentRect: new DOMRectReadOnly(0, 0, 800, 400),
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    };
    setTimeout(() => {
      this.callback([entry], this);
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

/*
 * jsdom does no layout, and React Flow measures every node before it shows it. With these, each
 * element has a size, so cards render visible and fit-to-view has numbers to work with. The
 * observer stubs themselves are in dom.ts, since every page that holds a graph needs them.
 */
Object.defineProperties(HTMLElement.prototype, {
  offsetHeight: { configurable: true, get: () => 400 },
  offsetWidth: { configurable: true, get: () => 800 },
});
Object.defineProperty(SVGElement.prototype, 'getBBox', {
  configurable: true,
  value: () => new DOMRect(0, 0, 40, 16),
});

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

// The console's built stylesheet (ci:local builds before this runs), so rows get their real
// sizes and the 4 px gap between them is really there.
const ASSETS = fileURLToPath(new URL('../../apps/console/dist/assets/', import.meta.url));
const stylesheet = (): string => {
  const name = readdirSync(ASSETS).find((f) => /^index-[\w-]+\.css$/.test(f));
  if (name === undefined) throw new Error('build the console first: no index CSS in dist/assets');
  return readFileSync(`${ASSETS}${name}`, 'utf8');
};

const CONSOLE = fileURLToPath(new URL('../../apps/console/', import.meta.url));

// The real SavedViews with its order kept in state, the way the runs page keeps it.
const ENTRY = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SavedViews } from './src/components/saved-views.tsx';
function Harness() {
  const [views, setViews] = useState(['Alpha', 'Bravo', 'Charlie', 'Delta'].map((name) => ({ name, query: 'status=' + name })));
  return createElement('div', { style: { width: '240px' } }, createElement(SavedViews, {
    views,
    current: '',
    hrefOf: (q) => '#/runs?' + q,
    onSave: () => {},
    onRemove: () => {},
    onMove: (name, index) => setViews((list) => {
      const rest = list.filter((v) => v.name !== name);
      rest.splice(index, 0, list.find((v) => v.name === name));
      return rest;
    }),
  }));
}
createRoot(document.getElementById('root')).render(createElement(Harness));
`;

let script = '';
let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: ENTRY, resolveDir: CONSOLE, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  script = bundle.outputFiles[0]?.text ?? '';
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

const open = async (): Promise<Page> => {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
  await page.setContent(`<style>${stylesheet()}</style><div id="root"></div>`);
  await page.addScriptTag({ content: script });
  await page.locator('[data-view="Delta"]').waitFor();
  return page;
};
const order = (page: Page): Promise<(string | null)[]> =>
  page.locator('[data-view]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-view')));
const box = async (page: Page, name: string) => {
  const b = await page.locator(`[data-view="${name}"]`).boundingBox();
  if (b === null) throw new Error(`no box for ${name}`);
  return b;
};

it('REQ-358: in Chromium a dragged view lands where it is dropped', async () => {
  const page = await open();
  try {
    const from = await box(page, 'Alpha');
    const to = await box(page, 'Charlie');
    // Playwright's Chromium drag sends dragover only at the release, so this checks the drop
    // and the end of the lift; the line during the drag is checked below with dispatched events.
    await page.mouse.move(from.x + 6, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 6, to.y + to.height / 2, { steps: 8 });
    await expect
      .poll(() => page.locator('[data-view="Alpha"]').getAttribute('data-drag'))
      .toBe('lifted');
    await page.mouse.up();
    await expect.poll(() => order(page)).toEqual(['Bravo', 'Charlie', 'Alpha', 'Delta']);
    await expect.poll(() => page.locator('[data-drag], [data-drop]').count()).toBe(0);
  } finally {
    await page.close();
  }
});

it('REQ-358: released in the gap between two rows, the view still lands on the row that showed the line', async () => {
  const page = await open();
  try {
    const charlie = await box(page, 'Charlie');
    const delta = await box(page, 'Delta');
    const gap = delta.y - (charlie.y + charlie.height);
    expect(gap).toBeGreaterThan(1);
    // Drag events go to whatever the real layout puts under each point, one DataTransfer
    // throughout, as a browser sends them.
    const result = await page.evaluate(
      async ({ over, inGap }) => {
        const data = new DataTransfer();
        const fire = (type: string, x: number, y: number, at?: Element): boolean => {
          const target = at ?? document.elementFromPoint(x, y);
          if (target === null) throw new Error(`nothing at ${String(x)},${String(y)}`);
          return target.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              dataTransfer: data,
            }),
          );
        };
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const alpha = document.querySelector('[data-view="Alpha"]');
        if (alpha === null) throw new Error('no Alpha row');
        fire('dragstart', 6, 30, alpha);
        await frame();
        fire('dragenter', over.x, over.y);
        fire('dragover', over.x, over.y);
        await frame();
        const lineOnRow = document
          .querySelector('[data-view="Charlie"]')
          ?.getAttribute('data-drop');
        const gapTag = document.elementFromPoint(inGap.x, inGap.y)?.tagName;
        // A drop is allowed only where dragover was cancelled.
        const allowed = !fire('dragover', inGap.x, inGap.y);
        await frame();
        const lineInGap = document
          .querySelector('[data-view="Charlie"]')
          ?.getAttribute('data-drop');
        if (allowed) fire('drop', inGap.x, inGap.y);
        fire('dragend', 6, 30, alpha);
        await frame();
        return { lineOnRow, gapTag, allowed, lineInGap };
      },
      {
        over: { x: charlie.x + 6, y: charlie.y + charlie.height / 2 },
        inGap: { x: charlie.x + 6, y: charlie.y + charlie.height + gap / 2 },
      },
    );
    expect(result).toEqual({ lineOnRow: 'after', gapTag: 'UL', allowed: true, lineInGap: 'after' });
    await expect.poll(() => order(page)).toEqual(['Bravo', 'Charlie', 'Alpha', 'Delta']);
    await expect
      .poll(() => page.locator('[data-drag], [data-drop], [data-landed="snap-back"]').count())
      .toBe(0);
  } finally {
    await page.close();
  }
});

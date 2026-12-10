import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isGroupChunk, LAZY_GROUPS, lazyGroupOf } from '../../../apps/console/bundle-budget.js';
import { checkBundle, groupOfFile, initialFiles } from '../../../scripts/check-bundle-size.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake build: index.html loading `initial`, plus every file in `files` under assets/. */
function dist(initial: string[], files: Record<string, number>, preload: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-bundle-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'assets'));
  // Random bytes don't compress, so a file's gzipped size is close to its size.
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, 'assets', name), randomBytes(bytes));
  }
  const scripts = initial.map(
    (f) => `<script type="module" crossorigin src="/console/assets/${f}"></script>`,
  );
  const links = preload.map(
    (f) => `<link rel="modulepreload" crossorigin href="/console/assets/${f}">`,
  );
  writeFileSync(
    join(dir, 'index.html'),
    `<html><head>${scripts.join('')}${links.join('')}</head></html>`,
  );
  return dir;
}

describe('check:bundle', () => {
  it('REQ-244: a build within budget passes and reports each group', () => {
    const dir = dist(['index-a.js'], { 'index-a.js': 50_000, 'builder-Bb12cd34.js': 30_000 });
    const { failures, lines, initialBytes } = checkBundle(dir);
    expect(failures).toEqual([]);
    expect(initialBytes).toBeGreaterThan(49_000);
    expect(lines.join('\n')).toMatch(/builder \(lazy\), 1 chunk\(s\), 200 KB budget/);
    expect(lines.join('\n')).toMatch(/charts \(lazy\): not built yet/);
  });

  it('REQ-088, REQ-244: initial JS over 200 KB fails, counting modulepreloads too', () => {
    const dir = dist(['index-a.js'], { 'index-a.js': 120_000, 'vendor-c.js': 100_000 }, [
      'vendor-c.js',
    ]);
    expect(checkBundle(dir).failures).toEqual([
      expect.stringMatching(/^initial JS is \d+\.\d KB, over 200 KB$/),
    ]);
  });

  it('REQ-244: a lazy group in the first load fails, however small', () => {
    const dir = dist(['index-a.js'], { 'index-a.js': 1_000, 'charts-Dd12cd34.js': 1_000 }, [
      'charts-Dd12cd34.js',
    ]);
    expect(checkBundle(dir).failures).toEqual([
      'assets/charts-Dd12cd34.js is in the first load, but the charts group is lazy',
    ]);
  });

  it('REQ-244: the builder group over its own 200 KB fails, across its chunks', () => {
    const dir = dist(['index-a.js'], {
      'index-a.js': 1_000,
      'builder-Ee12cd34.js': 110_000,
      'builder-Ff12cd34.js': 110_000,
    });
    expect(checkBundle(dir).failures).toEqual([
      expect.stringMatching(/^the builder group is .* over 200 KB$/),
    ]);
  });

  it('REQ-244: a missing build or a missing file is a failure, not a pass', () => {
    const empty = mkdtempSync(join(tmpdir(), 'relay-bundle-'));
    dirs.push(empty);
    expect(checkBundle(empty).failures[0]).toMatch(/index\.html is missing/);
    const dir = dist(['index-a.js', 'gone.js'], { 'index-a.js': 1_000 });
    expect(checkBundle(dir).failures).toEqual([
      '/console/assets/gone.js from index.html is not in the build',
    ]);
  });

  it('REQ-244: modules and built files map to their groups', () => {
    expect(
      lazyGroupOf(
        '/w/node_modules/.pnpm/@xyflow+react@12/node_modules/@xyflow/react/dist/index.js',
      ),
    ).toBe('builder');
    expect(lazyGroupOf('/w/apps/console/src/graph/graph-view.tsx')).toBe('builder');
    expect(lazyGroupOf('C:\\w\\node_modules\\uplot\\dist\\uPlot.esm.js')).toBe('charts');
    expect(lazyGroupOf('/w/apps/console/src/routes/runs-page.tsx')).toBeNull();
    // REQ-548: the support desk is its own lazy chunk; its flag gate stays in the shell.
    expect(lazyGroupOf('/w/apps/console/src/routes/support-desk/page.tsx')).toBe('support-desk');
    expect(lazyGroupOf('/w/apps/console/src/routes/support-desk-gate.tsx')).toBeNull();
    expect(groupOfFile('assets/builder-X1_x-2y3.js')).toBe('builder');
    expect(groupOfFile('assets/index-x1.js')).toBeNull();
    // Only the group's own chunk: a module named after the group, or a short hash, doesn't count.
    expect(groupOfFile('assets/builder-utils-Ab12cd34.js')).toBeNull();
    expect(groupOfFile('assets/builder-x1.js')).toBeNull();
    expect(isGroupChunk('builder-Ab12cd34.js', 'builder')).toBe(true);
    // A package's own src/graph/ isn't console source.
    expect(lazyGroupOf('/w/node_modules/some-lib/src/graph/index.js')).toBeNull();
    // REQ-486: the hosted trial page is its own lazy chunk too.
    expect(lazyGroupOf('/w/apps/console/src/routes/try/try-page.tsx')).toBe('try');
    // REQ-780: the operator pages are their own lazy chunk; the shell's probe stays in the shell.
    expect(lazyGroupOf('/w/apps/console/src/routes/operator/org-page.tsx')).toBe('operator');
    expect(lazyGroupOf('/w/apps/console/src/api/operator.ts')).toBe('operator');
    expect(lazyGroupOf('/w/apps/console/src/api/operator-probe.ts')).toBeNull();
    expect(lazyGroupOf('/w/apps/console/src/hooks/use-operator-nav.ts')).toBeNull();
    expect(LAZY_GROUPS.map((g) => g.name)).toEqual([
      'builder',
      'support-desk',
      'try',
      'charts',
      'operator',
    ]);
    expect(
      initialFiles('/nowhere', '<script type="module" src="https://cdn.example/x.js"></script>'),
    ).toEqual({
      files: [],
      missing: [],
    });
  });
});

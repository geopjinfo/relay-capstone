import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADDON_TESTS, PLANNED_ADDON_TESTS } from '../../../vitest.config.js';
import { currentGradedIds, pinnedIds, testId } from '../../../scripts/graded-ids.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

describe('pinned graded test ids', () => {
  it('REQ-204: every pinned graded test id is still collected by pnpm test:graded', () => {
    const pinned = pinnedIds(root);
    // The pin is never empty, or this test would pass by deleting the file.
    expect(pinned.length).toBeGreaterThan(800);
    const current = new Set(currentGradedIds(root));
    expect(pinned.filter((id) => !current.has(id))).toEqual([]);
  }, 120_000);

  it('REQ-204: a test id names its file as a posix path relative to the root, on Windows too', () => {
    // vitest reports E:/... with forward slashes while the root is E:\..., and drive case can differ.
    expect(
      testId('E:\\repo\\', 'E:/repo/apps/api/test/contract.int.test.ts', 'contract > REQ-085: x'),
    ).toBe('apps/api/test/contract.int.test.ts > contract > REQ-085: x');
    expect(testId('e:\\repo', 'E:\\repo\\test\\unit\\a.test.ts', 'a')).toBe(
      'test/unit/a.test.ts > a',
    );
    expect(testId('/repo/', '/repo/apps/web/b.test.ts', 'b > c')).toBe(
      'apps/web/b.test.ts > b > c',
    );
  });

  it('REQ-204: a test id refuses a file outside the root instead of pinning a drive or .. path', () => {
    expect(() => testId('E:\\repo', 'D:/other/a.test.ts', 'a')).toThrow(/outside/);
    expect(() => testId('/repo', '/elsewhere/a.test.ts', 'a')).toThrow(/outside/);
  });

  it('REQ-333: the graded manifest pins the sandbox route tests', () => {
    const path = 'apps/api/test/integration/routes/sandbox.int.test.ts';
    const source = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const names = Array.from(source.matchAll(/\bit\((['"])(REQ-333: .+?)\1,/g), (m) => m[2]);
    expect(names.length).toBeGreaterThanOrEqual(6);
    const pinned = new Set(pinnedIds(root));
    const ids = names.map((name) => `${path} > POST /sandbox/simulate (REQ-333) > ${name ?? ''}`);
    expect(ids.filter((id) => !pinned.has(id))).toEqual([]);
  });

  it('REQ-340: the graded manifest pins the template asset tests', () => {
    const path = 'test/unit/tooling/template-assets.test.ts';
    const source = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const names = Array.from(source.matchAll(/(['"])(REQ-340: .+?)\1/g), (match) => match[2]);
    expect(names.length).toBeGreaterThan(0);
    const pinned = new Set(pinnedIds(root));
    const ids = names.map((name) => `${path} > template assets > ${name ?? ''}`);
    expect(ids.filter((id) => !pinned.has(id))).toEqual([]);
  });

  it('REQ-204: every ADDON_TESTS exclusion matches a file, unless it is listed as planned', () => {
    for (const glob of PLANNED_ADDON_TESTS) expect(ADDON_TESTS).toContain(glob);
    const unmatched = ADDON_TESTS.filter(
      (glob) => !PLANNED_ADDON_TESTS.includes(glob) && globSync(glob, { cwd: root }).length === 0,
    );
    expect(unmatched).toEqual([]);
  });

  it('REQ-204: a planned exclusion that now matches files has to leave the planned list', () => {
    const built = PLANNED_ADDON_TESTS.filter((glob) => globSync(glob, { cwd: root }).length > 0);
    expect(built).toEqual([]);
  });
});

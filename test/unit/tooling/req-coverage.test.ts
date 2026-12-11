import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mustHaveIds, namedIds } from '../../../scripts/req-coverage.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

const spec = [
  '### REQ-001 Load data (M, PS §1)',
  '### REQ-010 Nice to have (G, SAD)',
  '### REQ-120 Gateway (A, add-on)',
  '### REQ-206 Doc debt (v2 Must, G0)',
  '### REQ-300 Builder (v2 Must, G7)',
  '### REQ-301 Polish (v2 Should, G7)',
  '### REQ-700 Tenancy ADR (v3 Must, T0)',
  '### REQ-701 Isolation (v3 Must, T1)',
  '### REQ-780 Nicety (v3 Could, T8)',
].join('\n');
const trace = [
  '| REQ-206 | t | v2 Must | A | G0 | SAD | m | doc | none | docs/x.md | manual |',
  '| REQ-300 | t | v2 Must | A | G7 | SAD | m | unit | a.test.ts | | done |',
  '| REQ-700 | t | v3 Must | A | T0 | SAD | m | doc | none | docs/adr | manual |',
].join('\n');

describe('req:coverage', () => {
  it('REQ-205: counts graded, v2 and v3 Musts, leaving out the ones traceability marks manual', () => {
    expect(mustHaveIds(spec, trace)).toEqual(['REQ-001', 'REQ-300', 'REQ-701']);
  });

  it('REQ-205: an id counts as covered wherever a test file names it, suffix ids included', () => {
    const ids = namedIds(["it('REQ-300: works')", "describe('REQ-253b live', () => {})"]);
    expect([...ids].sort()).toEqual(['REQ-253b', 'REQ-300']);
  });

  it('REQ-205: --strict passes on this repo, so every v2 and v3 Must has a test', () => {
    const out = execFileSync('node', ['scripts/req-coverage.mjs', '--strict'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(out).toMatch(/^Must Have: \d+, covered: \d+$/m);
    expect(out).not.toContain('No test yet');
  }, 60_000);
});

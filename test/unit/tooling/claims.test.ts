import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  lastReleaseDate,
  lintClaims,
  parseClaimsData,
  testFilesByReq,
  type ClaimsData,
  type LintInput,
} from '../../../apps/site/src/proof/claims.js';
import { renderProofMarkdown, renderProofPage } from '../../../apps/site/src/proof/render.js';
import { siteConfig } from '../../../apps/site/vite.config.js';

const repoDir = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoDir, path), 'utf8');
const data = parseClaimsData(
  JSON.parse(read('apps/site/src/claims.json')),
  JSON.parse(read('apps/site/src/measured.json')),
);
const real: LintInput = {
  data,
  page: read('apps/site/index.html'),
  readme: read('README.md'),
  traceability: read('docs/traceability.md'),
  changelog: read('CHANGELOG.md'),
  exists: (path) => existsSync(join(repoDir, path)),
};
const byReq = testFilesByReq(real.traceability);

const gitOk = (args: readonly string[]): boolean => {
  try {
    execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

// A small world for the lint's failure cases: one release, one done REQ, one claim.
const TRACE =
  '| REQ-900 | Thing | M | Area | src | docs | code | unit | t/thing.test.ts | none | done |';
const CHANGELOG = '## [Unreleased]\n\n## [v1.0] - 2026-12-01\n';
function world(over: Partial<ClaimsData> = {}, page?: string): LintInput {
  const base: ClaimsData = {
    claims: [{ id: 'fast', where: 'site', claim: 'It is fast.', security: false, proofs: ['t'] }],
    proofs: [
      {
        id: 't',
        kind: 'tests',
        what: 'Speed tests',
        reqs: ['REQ-900'],
        result: '3 of 3 tests passed in 1 files',
        date: '2026-12-02',
        commit: 'abcdef12',
      },
    ],
    measured: [],
  };
  const claims = over.claims ?? base.claims;
  return {
    data: { ...base, ...over },
    page:
      page ??
      claims
        .filter((c) => c.where === 'site')
        .map((c) => `<li data-claim="${c.id}"><a href="/proof.html#claim-${c.id}">Proof</a></li>`)
        .join(''),
    readme: '',
    traceability: TRACE,
    changelog: CHANGELOG,
    exists: () => true,
  };
}
const TM = {
  id: 'tm',
  kind: 'document',
  what: 'Threat model',
  path: 'docs/architecture/threat-model.md',
} as const;
const withModel = (): ClaimsData['proofs'] => [...world().data.proofs, TM];
const claim = (proofs: string[], security = false): ClaimsData['claims'] => [
  { id: 'fast', where: 'site', claim: 'It is fast.', security, proofs },
];

describe('claims and their proof (REQ-594)', () => {
  it('REQ-594: every claim on the landing page and in the README has a proof entry with a recent full result', () => {
    expect(lintClaims(real)).toEqual([]);
    expect(data.claims.filter((c) => c.where === 'site').length).toBeGreaterThanOrEqual(20);
    expect(data.claims.filter((c) => c.where === 'readme').length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-594: the claims lint holds itself: a fixture world with every rule met is clean', () => {
    expect(lintClaims(world())).toEqual([]);
  });

  it('REQ-594: fails a claim the page marks without an entry, or an entry the page does not mark or link', () => {
    expect(lintClaims(world({}, '<li data-claim="fast"></li><li data-claim="new"></li>'))).toEqual(
      expect.arrayContaining([
        'claim fast does not link its proof entry',
        'the landing page marks claim new, which has no proof entry',
      ]),
    );
    expect(lintClaims(world({}, '<p>nothing marked</p>'))).toContain(
      'claim fast is not marked on the site',
    );
  });

  it('REQ-594: fails a claim with no proof, or whose only proof has no recorded result', () => {
    expect(lintClaims(world({ claims: claim([]) }))).toContain('claim fast has no proof');
    expect(lintClaims(world({ claims: claim(['tm']), proofs: withModel() }))).toEqual(
      expect.arrayContaining([
        'claim fast has no proof with a recorded result',
        'proof t backs no claim',
      ]),
    );
    expect(lintClaims(world({ claims: claim(['nope']) }))).toContain(
      'claim fast cites nope, which is not a proof',
    );
  });

  it('REQ-594: fails a claim whose every result is older than the last release', () => {
    const stale = world();
    const old: LintInput = {
      ...stale,
      data: {
        ...stale.data,
        proofs: stale.data.proofs.map((p) =>
          p.kind === 'tests' ? { ...p, date: '2026-11-30' } : p,
        ),
      },
    };
    expect(lintClaims(old)).toContain('claim fast: t is older than the last release (2026-12-01)');
    expect(lastReleaseDate(read('CHANGELOG.md'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('REQ-594: fails a tests proof whose last run did not fully pass, or whose REQ has no done row', () => {
    const w = world();
    const failing: LintInput = {
      ...w,
      data: {
        ...w.data,
        proofs: w.data.proofs.map((p) =>
          p.kind === 'tests'
            ? { ...p, result: 'FAILED: 2 of 3 tests passed in 1 files', reqs: ['REQ-901'] }
            : p,
        ),
      },
    };
    expect(lintClaims(failing)).toEqual(
      expect.arrayContaining([
        'proof t: last result is not a full pass (FAILED: 2 of 3 tests passed in 1 files)',
        'proof t: REQ-901 is not done in traceability',
      ]),
    );
  });

  it('REQ-594: a security claim must cite the threat model', () => {
    expect(lintClaims(world({ claims: claim(['t'], true) }))).toContain(
      "security claim fast doesn't cite the threat model",
    );
    expect(lintClaims(world({ claims: claim(['t', 'tm'], true), proofs: withModel() }))).toEqual(
      [],
    );
    const security = data.claims.filter((c) => c.security);
    expect(security.map((c) => c.id)).toEqual(
      expect.arrayContaining(['trust-audit', 'trust-roles', 'trust-secrets', 'trust-ssrf']),
    );
  });

  it('REQ-594: the proof page and docs/proof.md are generated from the list, with the command, result, commit and date', () => {
    const page = renderProofPage(data, byReq);
    expect(read('apps/site/proof.html'), 'run `pnpm proof:render`').toBe(page);
    expect(read('docs/proof.md'), 'run `pnpm proof:render`').toBe(renderProofMarkdown(data, byReq));
    for (const c of data.claims) expect(page, c.id).toContain(`id="claim-${c.id}"`);
    for (const m of data.measured) expect(page, m.id).toContain(m.figure.replace(/&/g, '&amp;'));
    expect(page).toContain('docs/architecture/threat-model.md');
    expect(page).toMatch(/<code>pnpm vitest run [^<]+\.test\.ts/);
  });

  it('REQ-594: every recorded commit is in the history and no later than its date', () => {
    for (const p of data.proofs) {
      if (p.kind === 'document') continue;
      expect(
        gitOk(['cat-file', '-e', `${p.commit}^{commit}`]),
        `${p.id}: ${p.commit} missing; run \`git fetch --unshallow origin\` in a shallow clone`,
      ).toBe(true);
      expect(
        gitOk(['merge-base', '--is-ancestor', p.commit, 'HEAD']),
        `${p.id}: ${p.commit} is not in this branch's history`,
      ).toBe(true);
      const committed = execFileSync('git', ['log', '-1', '--format=%cs', p.commit], {
        cwd: repoDir,
        encoding: 'utf8',
      }).trim();
      expect(committed <= p.date, `${p.id}: ${p.commit} is from ${committed}`).toBe(true);
    }
  });

  it('REQ-594: the site builds the proof page beside the landing page', () => {
    const input = siteConfig.build?.rolldownOptions?.input;
    const pages = typeof input === 'object' && !Array.isArray(input) ? Object.values(input) : [];
    expect(pages.map((p) => p.split('/').at(-1))).toEqual(['index.html', 'proof.html']);
  });
});

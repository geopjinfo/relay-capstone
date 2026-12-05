import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildWiki,
  diffWiki,
  rewriteLinks,
  sadMap,
  sections,
} from '../../../scripts/wiki-build.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const R = 'o/r';

describe('wiki build', () => {
  it('REQ-578: builds every page from main, with no repo-relative link or v2 tag left', () => {
    const pages = buildWiki(repo, R);
    expect([...pages.keys()].sort()).toEqual(
      [
        'API',
        'Architecture',
        'Demo',
        'Design-decisions',
        'Glossary',
        'Home',
        'Run-state-machine-and-recovery',
        'Runbook',
        'Setup',
        'Throughput-and-capacity',
        'Verification-and-limitations',
        'Verification-report',
        '_Sidebar',
      ].sort(),
    );
    for (const [name, text] of pages) {
      expect(text, name).not.toMatch(/\]\((?!https?:|mailto:|#)[^)]*\.(md|png|svg)/);
      expect(text, name).not.toMatch(/(src|srcset)="(?!https?:)/);
      expect(text, name).not.toContain('<!-- v2:');
      expect(text, name).not.toContain('<!-- doc:');
    }
    expect(pages.get('Architecture')).toContain('## Design document map');
    expect(pages.get('Verification-and-limitations')).toContain('## Known limitations');
    expect(pages.get('Verification-and-limitations')).toContain('## Throughput and capacity');
    expect(pages.get('Throughput-and-capacity')).toContain('## Estimates past what was measured');
  });

  it('REQ-578: links to wiki pages stay wiki links; repo files go to blob, folders to tree, images to raw', () => {
    const text = [
      '[s](#setup) [k](#known-limitations) [d](docs/DEMO.md#scene-1) [v](docs/verification-report.md)',
      '[sad](docs/architecture/SAD.md#6-engine-internals) [p](pack/) [web](https://x.test/a.md)',
      '![pic](docs/images/a.png) [![pic](docs/images/b.png)](docs/images/b.png)',
      '<img src="docs/assets/banner.svg"> <a href="#api-documentation">API</a> <a href="LICENSE">L</a>',
    ].join('\n');
    expect(rewriteLinks(text, 'README.md', R).split('\n')).toEqual([
      '[s](Setup) [k](Verification-and-limitations#known-limitations) [d](Demo#scene-1) [v](Verification-report)',
      '[sad](https://github.com/o/r/blob/main/docs/architecture/SAD.md#6-engine-internals) [p](https://github.com/o/r/tree/main/pack/) [web](https://x.test/a.md)',
      '![pic](https://raw.githubusercontent.com/o/r/main/docs/images/a.png) [![pic](https://raw.githubusercontent.com/o/r/main/docs/images/b.png)](https://github.com/o/r/blob/main/docs/images/b.png)',
      '<img src="https://raw.githubusercontent.com/o/r/main/docs/assets/banner.svg"> <a href="API">API</a> <a href="https://github.com/o/r/blob/main/LICENSE">L</a>',
    ]);
    // A doc's relative links resolve from the doc's own folder.
    expect(rewriteLinks('[r](../README.md#setup) [x](RUNBOOK.md#top)', 'docs/DEMO.md', R)).toBe(
      '[r](Setup) [x](Runbook#top)',
    );
  });

  it('REQ-578: the SAD map lists every SAD section and fails when a section is added or dropped', () => {
    const sad = Array.from(
      { length: 18 },
      (_, i) => `## ${String(i + 1)}. Part ${String(i + 1)}\n`,
    ).join('');
    expect(sadMap(sad, R)).toContain(
      '| [6. Part 6](https://github.com/o/r/blob/main/docs/architecture/SAD.md#6-part-6) |',
    );
    expect(() => sadMap(`${sad}## 19. New\n`, R)).toThrow(/add sections 19, drop none/);
    expect(() => sadMap(sad.replace('## 3. Part 3\n', ''), R)).toThrow(/add sections none, drop 3/);
  });

  it('REQ-578: H2 sections ignore headings inside code fences', () => {
    const s = sections('intro\n## A\na\n```\n## not\n```\n## B\nb\n');
    expect([...s.keys()]).toEqual(['__intro__', 'A', 'B']);
    expect(s.get('A')).toBe('a\n```\n## not\n```\n');
  });

  it('REQ-578: --diff names the pages that changed, are new, or exist only in the wiki', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-wiki-'));
    try {
      writeFileSync(join(dir, 'Home.md'), 'same\n');
      writeFileSync(join(dir, 'Setup.md'), 'old\n');
      writeFileSync(join(dir, 'Old-page.md'), 'x\n');
      const pages = new Map([
        ['Home', 'same\n'],
        ['Setup', 'new\n'],
        ['API', 'new page\n'],
      ]);
      expect(diffWiki(pages, dir)).toEqual({ changed: ['Setup', 'API'], extra: ['Old-page'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

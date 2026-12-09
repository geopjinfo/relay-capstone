import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as contract from '@relay/contract';
import { describe, expect, it } from 'vitest';

const repoDir = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoDir, path), 'utf8');

/**
 * Every `bodyLimit:` the api sets, in bytes. A limit may be a number, a const declared anywhere in
 * apps/api/src, or a @relay/contract export (an object's field too), combined with `*` and `+`.
 * Anything else throws, so a new limit can't hide from the published range.
 */
function apiBodyLimits(): { file: string; bytes: number }[] {
  const files = readdirSync(join(repoDir, 'apps/api/src'), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ file: `apps/api/src/${f}`, text: read(`apps/api/src/${f}`) }));
  const consts = new Map<string, string>();
  for (const { text } of files)
    for (const m of text.matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]*) = ([^;\n]+);/gm))
      consts.set(m[1] ?? '', (m[2] ?? '').trim());
  const factor = (term: string, depth: number): number => {
    if (/^[\d_]+$/.test(term)) return Number(term.replace(/_/g, ''));
    const local = consts.get(term);
    if (local !== undefined && depth < 5) return evaluate(local, depth + 1);
    const [name = '', key] = term.split('.');
    const value: unknown =
      key === undefined
        ? Reflect.get(contract, name)
        : Reflect.get(Object(Reflect.get(contract, name)), key);
    if (typeof value !== 'number') throw new Error(`can't resolve body limit term "${term}"`);
    return value;
  };
  const evaluate = (expr: string, depth: number): number =>
    expr
      .split('+')
      .map((sum) => sum.split('*').reduce((a, t) => a * factor(t.trim(), depth), 1))
      .reduce((a, b) => a + b, 0);
  return files.flatMap(({ file, text }) =>
    [...text.matchAll(/bodyLimit:\s*([^,}\n]+)/g)].map((m) => ({
      file,
      bytes: evaluate((m[1] ?? '').trim(), 0),
    })),
  );
}
const REPO = 'https://github.com/geopjinfo/relay-capstone';

interface Result {
  readonly id: string;
  readonly what: string;
  readonly figure: string;
  readonly setup: string;
  readonly status: 'measured' | 'waiting';
  readonly date: string | null;
  readonly commit: string | null;
  readonly command: string;
  readonly source: string;
  readonly source_path: string;
  readonly caveat: string;
}
interface Limit {
  readonly id: string;
  readonly what: string;
  readonly value: string;
  readonly set_by: string;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || v.trim() === '')
    throw new Error(`${name} must be a non-empty string`);
  return v;
};
const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null
    ? (Object.entries(o).find(([k]) => k === key)?.[1] ?? null)
    : null;
const list = (v: unknown, name: string): unknown[] => {
  if (!Array.isArray(v) || v.length === 0) throw new Error(`${name} must be a non-empty list`);
  return v;
};

/** The list as committed, checked field by field so a typo fails here and not on the page. */
function parse(raw: unknown): { results: Result[]; limits: Limit[] } {
  const results = list(field(raw, 'results'), 'results').map((r, i): Result => {
    const at = `results[${String(i)}]`;
    const status = field(r, 'status');
    if (status !== 'measured' && status !== 'waiting') throw new Error(`${at}.status`);
    const date = field(r, 'date');
    const commit = field(r, 'commit');
    return {
      id: str(field(r, 'id'), `${at}.id`),
      what: str(field(r, 'what'), `${at}.what`),
      figure: str(field(r, 'figure'), `${at}.figure`),
      setup: str(field(r, 'setup'), `${at}.setup`),
      status,
      date: date === null ? null : str(date, `${at}.date`),
      commit: commit === null ? null : str(commit, `${at}.commit`),
      command: str(field(r, 'command'), `${at}.command`),
      source: str(field(r, 'source'), `${at}.source`),
      source_path: str(field(r, 'source_path'), `${at}.source_path`),
      caveat: str(field(r, 'caveat'), `${at}.caveat`),
    };
  });
  const limits = list(field(raw, 'limits'), 'limits').map((l, i): Limit => {
    const at = `limits[${String(i)}]`;
    return {
      id: str(field(l, 'id'), `${at}.id`),
      what: str(field(l, 'what'), `${at}.what`),
      value: str(field(l, 'value'), `${at}.value`),
      set_by: str(field(l, 'set_by'), `${at}.set_by`),
    };
  });
  return { results, limits };
}

const proof = parse(JSON.parse(read('apps/site/src/measured.json')));

const html = read('apps/site/index.html');
const readme = read('README.md');

/** HTML text as a reader sees it: tags dropped, the few entities the page uses decoded. */
function text(fragment: string): string {
  return (
    fragment
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;|&#x27;|&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      // A tag closing right before punctuation leaves a space the reader doesn't see.
      .replace(/ ([,.;:])/g, '$1')
      .trim()
  );
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\- ]/g, '')
    .replace(/ /g, '-');
}

/** The markdown section under the heading whose anchor is `anchor`, up to the next heading of its level. */
function sectionOf(markdown: string, anchor: string): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex(
    (l) => /^#{2,3} /.test(l) && slug(l.replace(/^#+ /, '')) === anchor,
  );
  if (start < 0) return '';
  const level = /^#+/.exec(lines[start] ?? '')?.[0].length ?? 2;
  const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${String(level)}} `).test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

const siteSection = /<section class="measured"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
const readmeSection = sectionOf(readme, 'published-proof');

function siteItem(id: string): string {
  return (
    new RegExp(`<li class="measured-item" id="measured-${id}">([\\s\\S]*?)</li>`).exec(
      siteSection,
    )?.[1] ?? ''
  );
}

function readmeRow(cells: string): string[] {
  return cells
    .split('|')
    .slice(1, -1)
    .map((c) => c.trim());
}

function git(args: readonly string[]): string {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
}

function gitOk(args: readonly string[]): boolean {
  try {
    execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('published proof (REQ-484)', () => {
  it('REQ-484: a measured result carries its date, commit and command; a waiting one has neither date nor commit', () => {
    for (const r of proof.results) {
      expect(r.id, r.id).toMatch(/^[a-z-]+$/);
      expect(r.command, r.id).toMatch(/(^|\s)pnpm /);
      expect(r.source_path, r.id).toMatch(/^[\w./-]+#[\w-]+$/);
      if (r.status === 'measured') {
        expect(r.date, r.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(r.commit, r.id).toMatch(/^[0-9a-f]{8}$/);
      } else {
        expect([r.date, r.commit], r.id).toEqual([null, null]);
      }
    }
  });

  it('REQ-484: publishes the load benchmark, the gate duplicate count and the real-API drills', () => {
    const sources = proof.results.map((r) => r.source);
    expect(sources).toEqual(expect.arrayContaining(['E-013', 'E-024', 'E-025']));
    expect(proof.results.some((r) => r.command.startsWith('pnpm gate:graded'))).toBe(true);
    expect(proof.results.some((r) => r.command.includes('pnpm load --scenario 5'))).toBe(true);
    expect(proof.results.filter((r) => r.command.includes('pnpm drill:real-api'))).toHaveLength(2);
    expect(proof.limits.map((l) => l.id)).toEqual([
      'step-cap',
      'request-body',
      'rate-limits',
      'queue-admission',
    ]);
  });

  it('REQ-484: the Stripe row carries the complete Stripe run E-025 records', () => {
    const stripe = proof.results.find((r) => r.id === 'drill-stripe');
    expect(stripe?.status).toBe('measured');
    expect(stripe?.command).toContain('STRIPE_TEST_SECRET_KEY=sk_test_...');
    expect(stripe?.command).not.toContain('stand-in');
    // The figure and commit must be the ones E-025 logged for a complete, clean run against Stripe.
    const e025 = sectionOf(read('EXPERIMENTS.md'), stripe?.source_path.split('#')[1] ?? '');
    expect(e025).toMatch(/complete: true`, `dirty: false`, `stripe_target: stripe`/);
    expect(e025).toContain(`\`${stripe?.commit ?? ''}\``);
    expect(e025).toContain('Stripe: 10 kills, 0 duplicates');
    expect(stripe?.figure).toBe('0 repeats from 10 kills');
  });

  // Three git processes per result; under the full coverage run they took past the 5 s default.
  it(
    'REQ-484: every measured commit is in the history and no later than the date it claims',
    { timeout: 30_000 },
    () => {
      // A clone made with --depth can lack an older cited commit; say so instead of a bare git error.
      const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
      const fix = shallow
        ? 'this clone is shallow and needs full history: run `git fetch --unshallow origin`'
        : 'fetch origin main, which holds it';
      for (const r of proof.results) {
        if (r.commit === null || r.date === null) continue;
        expect(
          gitOk(['cat-file', '-e', `${r.commit}^{commit}`]),
          `${r.id}: ${r.commit} isn't in this clone; ${fix}`,
        ).toBe(true);
        const committed = git(['log', '-1', '--format=%cs', r.commit]).trim();
        expect(committed <= r.date, `${r.id}: ${r.commit} is from ${committed}`).toBe(true);
        expect(
          gitOk(['merge-base', '--is-ancestor', r.commit, 'HEAD']),
          `${r.id}: ${r.commit} is in this clone but not an ancestor of HEAD; ${fix}`,
        ).toBe(true);
      }
    },
  );

  it('REQ-484: each result points at the record that holds it, and that record names the commit', () => {
    for (const r of proof.results) {
      const [file = '', anchor = ''] = r.source_path.split('#');
      const section = sectionOf(read(file), anchor);
      expect(section, `${r.id}: ${r.source_path}`).not.toBe('');
      if (r.commit !== null) expect(section, r.id).toContain(r.commit.slice(0, 7));
    }
  });

  it('REQ-484: the landing page shows every result with its figure, date, commit, command and caveat', () => {
    expect(siteSection).not.toBe('');
    const ids = [...siteSection.matchAll(/<li class="measured-item" id="measured-([^"]+)">/g)].map(
      (m) => m[1],
    );
    expect(ids).toEqual(proof.results.map((r) => r.id));
    for (const r of proof.results) {
      const item = siteItem(r.id);
      const shown = text(item);
      for (const part of [r.what, r.figure, r.setup, r.command, r.caveat]) {
        expect(shown, r.id).toContain(part);
      }
      expect(item, r.id).toContain(`href="${REPO}/blob/main/${r.source_path}"`);
      if (r.date === null || r.commit === null) {
        expect(shown, r.id).toMatch(/Not run yet/);
        expect(item, r.id).not.toContain('/commit/');
      } else {
        expect(shown, r.id).toContain(r.date);
        expect(item, r.id).toContain(`href="${REPO}/commit/${r.commit}"`);
      }
    }
  });

  it('REQ-484: the landing page lists every documented limit with its value and what sets it', () => {
    const rows = [...siteSection.matchAll(/<tr id="limit-([^"]+)">([\s\S]*?)<\/tr>/g)];
    expect(rows.map((m) => m[1])).toEqual(proof.limits.map((l) => l.id));
    for (const l of proof.limits) {
      const row = text(rows.find((m) => m[1] === l.id)?.[2] ?? '');
      expect(row, l.id).toBe(`${l.what} ${l.value} ${l.set_by}`);
    }
  });

  it('REQ-484: the README carries the same results and limits', () => {
    expect(readmeSection).not.toBe('');
    const rows = readmeSection
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| ---') && !l.startsWith('|---'))
      .map(readmeRow);
    for (const r of proof.results) {
      const row = rows.find((cells) => cells[0] === r.what);
      expect(row, r.id).toBeDefined();
      const joined = (row ?? []).join(' | ');
      expect(joined, r.id).toContain(r.figure);
      expect(joined, r.id).toContain(`\`${r.command}\``);
      if (r.commit !== null && r.date !== null) {
        expect(row?.[2], r.id).toBe(r.date);
        expect(row?.[3], r.id).toBe(`[\`${r.commit}\`](${REPO}/commit/${r.commit})`);
      } else {
        expect([row?.[2], row?.[3]], r.id).toEqual(['Not run yet', 'none']);
      }
      expect(row?.[5], r.id).toBe(`[${r.source}](${r.source_path})`);
      expect(readmeSection.split('\n'), r.id).toContain(`- **${r.figure}.** ${r.caveat}`);
    }
    for (const l of proof.limits) {
      expect(rows, l.id).toContainEqual([
        l.what,
        l.value,
        l.set_by.replace(/([A-Z_]{4,})/g, '`$1`'),
      ]);
    }
  });

  it('REQ-484: each documented limit matches the default in the code', () => {
    const value = (id: string): string => proof.limits.find((l) => l.id === id)?.value ?? '';
    const num = (path: string, pattern: RegExp): number => {
      const m = pattern.exec(read(path));
      if (m?.[1] === undefined) throw new Error(`${pattern.source} not found in ${path}`);
      return Number(m[1].replace(/_/g, ''));
    };
    const shown = (n: number): string => n.toLocaleString('en-US');

    const ceiling = num(
      'apps/worker/src/config.ts',
      /ENGINE_MAX_STEPS_CEILING: int\(\d+\)\.default\(([\d_]+)\)/,
    );
    expect(value('step-cap')).toBe(`limits.max_steps, at most ${shown(ceiling)}`);

    expect(num('apps/api/src/app.ts', /BODY_LIMIT_BYTES = ([\d_]+);/)).toBe(1_048_576);
    expect(value('request-body')).toBe('1 MiB');
    // Webhooks and manual triggers take the api default; a route-level cap would make "1 MiB" wrong.
    const triggers = read('apps/api/src/routes/trigger-routes.ts');
    for (const route of ["'/workflows/:workflowId/trigger'", "'/hooks/:workflowId'"]) {
      const options = new RegExp(`app\\.post\\(\\s*${route},\\s*(\\{[^}]*\\})`).exec(triggers)?.[1];
      expect(options, route).toBeDefined();
      expect(options, route).not.toMatch(/bodyLimit/);
    }
    // The smallest and largest caps set anywhere in the api are the range the "set by" note names.
    const caps = apiBodyLimits().map((c) => c.bytes);
    expect(caps.length).toBeGreaterThan(10);
    const setBy = proof.limits.find((l) => l.id === 'request-body')?.set_by;
    expect(setBy).toContain(`from ${String(Math.min(...caps) / 1_024)} KiB`);
    expect(setBy).toContain(`to ${String(Math.max(...caps) / 1_048_576)} MiB`);

    const setting = (key: string): number =>
      num(
        'packages/contract/src/settings.ts',
        new RegExp(`numericSetting\\(\\s*'${key}',\\s*'\\w+',\\s*([\\d_]+)`),
      );
    const window = num(
      'apps/api/src/config.ts',
      /RELAY_RATE_WINDOW_SECONDS: int\(\d+, [\d_]+\)\.default\(([\d_]+)\)/,
    );
    expect(proof.limits.find((l) => l.id === 'rate-limits')?.what).toBe(
      `Requests per ${String(window)} s window under the production profile`,
    );
    expect(value('rate-limits')).toBe(
      `${shown(setting('hook_ip'))} per address on /hooks, ${shown(setting('hook_workflow'))} per workflow, ${shown(setting('api_key'))} per API key`,
    );

    const ready = num(
      'apps/api/src/config.ts',
      /RELAY_MAX_READY_JOBS: int\(\d+, [\d_]+\)\.default\(([\d_]+)\)/,
    );
    expect(value('queue-admission')).toBe(shown(ready));
  });
});

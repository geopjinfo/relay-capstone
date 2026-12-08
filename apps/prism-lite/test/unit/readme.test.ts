import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PRISM_ERRORS, errorType, type AppErrorCode } from '../../src/domain/errors.js';
import { BUNDLED_PACK_DIR, loadPackData } from '../../src/domain/pack-data.js';
import { scorePrompt } from '../../src/domain/router/router.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const README_PATH = resolve(ROOT, 'apps/prism-lite/README.md');
const readme = readFileSync(README_PATH, 'utf8');

/** The body of a `## Heading` section, up to the next `## `. */
function section(title: string): string {
  const start = readme.indexOf(`\n## ${title}\n`);
  if (start < 0) return '';
  const rest = readme.slice(start + title.length + 5);
  const end = rest.search(/\n## /);
  return end < 0 ? rest : rest.slice(0, end);
}

const rows = (text: string): string[][] =>
  text
    .split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('|---'))
    .map((l) =>
      l
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((c) => c.trim()),
    );

/** Every code a reply can carry: the gateway's own plus the app shell's. */
const STATUS: Readonly<Record<AppErrorCode, number>> = {
  ...PRISM_ERRORS,
  request_too_large: 413,
  not_found: 404,
  internal: 500,
};
const isCode = (c: string): c is AppErrorCode => c in STATUS;

const code = (cell: string | undefined): string => (cell ?? '').replace(/^`|`$/g, '');

describe('apps/prism-lite/README.md', () => {
  it('REQ-533: has the brief sections: setup, API and errors, architecture, routing and failover, cache scoping, decisions, known limits, demo', () => {
    for (const title of [
      'Setup',
      'API',
      'Architecture',
      'Routing and failover',
      'Caching and its scope',
      'Design decisions',
      'Known limits',
      'Demo segment (60 to 90 s)',
    ])
      expect(section(title), title).not.toBe('');
    expect(readme.split('\n')[0]).toMatch(/^<!-- doc: vetted \d{4}-\d{2}-\d{2} -->$/);
  });

  it('REQ-533: the error table lists every code the gateway answers with, at its status and type', () => {
    const table = rows(
      readme.slice(readme.indexOf('### Errors'), readme.indexOf('## Architecture')),
    )
      .slice(1)
      .map(([c, status, type]) => ({ code: code(c), status: Number(status), type: code(type) }));
    const expected = Object.entries(STATUS).map(([c, status]) => ({
      code: c,
      status,
      type: isCode(c) ? errorType(c) : 'unknown',
    }));
    expect(table).toEqual(expect.arrayContaining(expected));
    expect(table).toHaveLength(expected.length);
    // Relay retries what D-236 makes transient: rate limits and upstream or server failures.
    const retried = rows(
      readme.slice(readme.indexOf('### Errors'), readme.indexOf('## Architecture')),
    )
      .slice(1)
      .filter((r) => r[4]?.startsWith('yes') === true)
      .map(([c]) => code(c));
    const transient = Object.entries(STATUS)
      .filter(([, status]) => status === 429 || status >= 500)
      .map(([c]) => c);
    expect(retried.sort()).toEqual(transient.sort());
  });

  it('REQ-533: the key table matches the bundled pack', async () => {
    const pack = await loadPackData(BUNDLED_PACK_DIR);
    const table = rows(section('Setup').slice(section('Setup').indexOf('### Keys in the pack')));
    // Every pack key plus the demo key, and nothing else.
    expect(pack.keys.length).toBeGreaterThan(0);
    expect(table.slice(1)).toHaveLength(pack.keys.length + 1);
    for (const key of pack.keys) {
      const row = table.find(([k]) => code(k) === key.key);
      expect(row, key.key).toBeDefined();
      expect(row?.[2]).toBe(`${String(key.rpmLimit)} a minute`);
      const usd = Number(key.monthlyBudgetMicros) / 1_000_000;
      expect(row?.[3]).toBe(usd === 0 ? '0' : `${String(usd)} USD`);
      for (const alias of key.allowedModels) expect(row?.[1]).toContain(`\`${alias}\``);
    }
  });

  it('REQ-533: every relative link and every pnpm script it names exists', () => {
    const scripts = z
      .object({ scripts: z.record(z.string(), z.string()) })
      .parse(JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))).scripts;
    for (const [, name] of readme.matchAll(/pnpm (prism:[a-z:]+)/g))
      expect(scripts, String(name)).toHaveProperty(String(name));
    for (const [, target] of readme.matchAll(/\]\((\.[^)#]+)(?:#[^)]*)?\)/g))
      expect(existsSync(resolve(dirname(README_PATH), String(target))), String(target)).toBe(true);
  });

  it('REQ-533: the demo segment fits 60 to 90 s, and its auto prompts route as it says', () => {
    const beats = rows(section('Demo segment (60 to 90 s)').split('```')[0] ?? '').slice(1);
    const total = beats.reduce((s, [, , t]) => s + Number.parseInt(t ?? '', 10), 0);
    expect(total).toBeGreaterThanOrEqual(60);
    expect(total).toBeLessThanOrEqual(90);
    const commands = section('Demo segment (60 to 90 s)').split('```')[1] ?? '';
    const beat2 = commands.slice(commands.indexOf('# 2.'), commands.indexOf('# 3.'));
    const prompts = [...beat2.matchAll(/^(?:for q in |\s+)'([^']+)'(?: \\)?(?:; do)?$/gm)].map(
      ([, q]) => String(q),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts.map((q) => scorePrompt(q).alias)).toEqual(['fast', 'smart']);
  });
});

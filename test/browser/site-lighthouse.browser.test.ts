import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// Lighthouse on the built landing page (G7h, D-1833): 95 or more in performance,
// accessibility, best practices and SEO on its default mobile profile (a throttled mid-range
// phone on slow 4G), served with the strict CSP Caddy sends. `@lhci/cli` runs Lighthouse in the
// same Chromium the other browser tests use.
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'] as const;
const FLOOR = 0.95;

// The few report fields read here, checked as they are read; the report's types aren't exported.
const get = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const score = (value: unknown): number | null => {
  const s = get(value, 'score');
  return typeof s === 'number' ? s : null;
};

let site: SiteServer | undefined;
let out: string | undefined;

beforeAll(async () => {
  site = await serveSite();
  out = mkdtempSync(join(tmpdir(), 'relay-lhci-'));
}, 120_000);

afterAll(async () => {
  await site?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

function lhci(args: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(REPO, 'node_modules/.bin/lhci'), args, {
      cwd,
      env: { ...process.env, CHROME_PATH: chromium.executablePath() },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, output });
    });
  });
}

it('REQ-400: the landing page scores 95 or more in every Lighthouse category on mobile', async () => {
  if (site === undefined || out === undefined) throw new Error('not started');
  const run = await lhci(
    [
      'collect',
      `--url=${site.url}`,
      '--numberOfRuns=1',
      '--settings.chromeFlags=--headless=new --no-sandbox',
    ],
    out,
  );
  expect(run.code, run.output).toBe(0);
  const dir = join(out, '.lighthouseci');
  const file = readdirSync(dir).find((f) => f.startsWith('lhr-') && f.endsWith('.json'));
  if (file === undefined) throw new Error(`no report in ${dir}`);
  const report: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const below = CATEGORIES.flatMap((id) => {
    const category = get(get(report, 'categories'), id);
    const value = score(category);
    if (value !== null && value >= FLOOR) return [];
    // Names the audits that cost points, so a failure says what to fix.
    const refs = get(category, 'auditRefs');
    const lost = (Array.isArray(refs) ? refs : []).flatMap((ref: unknown) => {
      const audit = String(get(ref, 'id'));
      const result = score(get(get(report, 'audits'), audit));
      const weight = get(ref, 'weight');
      return typeof weight === 'number' && weight > 0 && result !== null && result < 1
        ? [`${audit} (${String(result)})`]
        : [];
    });
    return [`${id}: ${String(value)}, lost on ${lost.join(', ')}`];
  });
  expect(below).toEqual([]);
}, 240_000);

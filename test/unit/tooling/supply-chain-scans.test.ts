import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// REQ-271, D-1706: images are scanned on every ci:local run and nightly, and CodeQL runs weekly,
// with nothing added to the per-PR Actions run.

const repo = new URL('../../../', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, repo), 'utf8');
const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (v, k) => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined),
    value,
  );
const keysOf = (v: unknown): string[] =>
  typeof v === 'object' && v !== null ? Object.keys(v) : [];
const stepsOf = (job: unknown): unknown[] => {
  const s = field(job, 'steps');
  return Array.isArray(s) ? s : [];
};

describe('supply chain scans (REQ-271)', () => {
  it('REQ-271: the image scan pins trivy by digest and fails on fixable HIGH or CRITICAL findings', () => {
    const script = text('scripts/scan-images.sh');
    expect(script).toMatch(/^TRIVY=aquasec\/trivy:[\d.]+@sha256:[0-9a-f]{64}$/m);
    for (const flag of [
      '--scanners vuln',
      '--severity HIGH,CRITICAL',
      '--ignore-unfixed',
      '--exit-code 3',
      '--ignorefile /relay/trivy-ignore.txt',
    ])
      expect(script).toContain(flag);
    expect(script).toContain('images=(relay-api:local relay-worker:local)');
  });

  it('REQ-271: every accepted finding in ops/security/trivy-ignore.txt carries a reason and a date to look again', () => {
    const lines = text('ops/security/trivy-ignore.txt').split('\n');
    lines.forEach((line, i) => {
      if (line.trim() === '' || line.startsWith('#')) return;
      expect(line, `line ${String(i + 1)}`).toMatch(/^(CVE|GHSA)-[\w-]+$/);
      const note: string[] = [];
      for (let j = i - 1; j >= 0 && (lines[j] ?? '').startsWith('# '); j--)
        note.unshift((lines[j] ?? '').slice(2));
      expect(note.join(' '), `line ${String(i + 1)} needs a reason`).toMatch(/\S{3,}.*\S{3,}/);
      expect(note.join(' '), `line ${String(i + 1)} needs a date`).toMatch(
        /Look again \d{4}-\d{2}-\d{2}/,
      );
    });
  });

  it('REQ-271: the runtime images drop npm, which the service never runs', () => {
    for (const app of ['api', 'worker', 'prism-lite']) {
      const file = text(`apps/${app}/Dockerfile`);
      const runtime = file.slice(file.lastIndexOf('\nFROM '));
      expect(runtime, app).toContain(
        'RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx',
      );
    }
  });

  it('REQ-271: ci:local and the nightly job scan the images after the graded gate built them', () => {
    const local = text('scripts/ci-local.sh');
    const gate = local.indexOf('bash scripts/gate-graded.sh');
    const scan = local.indexOf('bash scripts/scan-images.sh');
    expect(gate).toBeGreaterThan(-1);
    expect(scan).toBeGreaterThan(gate);
    const nightly: unknown = parse(text('.github/workflows/nightly-drills.yml'));
    const runs = stepsOf(field(nightly, 'jobs', 'gate')).map((s) => String(field(s, 'run')));
    const gateStep = runs.findIndex((r) => r.includes('pnpm gate:graded'));
    const scanStep = runs.findIndex((r) => r.includes('bash scripts/scan-images.sh'));
    expect(gateStep).toBeGreaterThan(-1);
    expect(scanStep).toBeGreaterThan(gateStep);
    // Nothing new on the pull request run.
    expect(text('.github/workflows/ci.yml')).not.toMatch(/scan-images|codeql/);
  });

  it('REQ-271: CodeQL runs weekly and by hand with security queries, never on pull requests', () => {
    const wf: unknown = parse(text('.github/workflows/codeql.yml'));
    expect(keysOf(field(wf, 'on')).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(field(wf, 'permissions')).toEqual({ contents: 'read' });
    const job = field(wf, 'jobs', 'analyze');
    expect(field(job, 'permissions')).toEqual({ contents: 'read', 'security-events': 'write' });
    const init = stepsOf(job).find((s) =>
      String(field(s, 'uses')).startsWith('github/codeql-action/init@'),
    );
    expect(field(init, 'with', 'languages')).toBe('javascript-typescript');
    expect(field(init, 'with', 'queries')).toBe('security-extended');
    expect(String(field(init, 'with', 'config'))).toContain('paths-ignore:');
    const used = [...text('.github/workflows/codeql.yml').matchAll(/uses:\s*(\S+)/g)].map(
      (m) => m[1] ?? '',
    );
    // A full commit, never an annotated tag's object id.
    expect(used).toContain('github/codeql-action/init@915412ff23e8b7659517e607487dbeae018f2934');
    for (const u of used) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const repo = new URL('../../../', import.meta.url);
const seeds: unknown = JSON.parse(
  readFileSync(new URL('pack/data/seed_workflows.json', repo), 'utf8'),
);
const field: unknown =
  typeof seeds === 'object' && seeds !== null && 'workflows' in seeds ? seeds.workflows : seeds;
const runaway: unknown = (Array.isArray(field) ? field : []).find(
  (w: unknown) => typeof w === 'object' && w !== null && 'id' in w && w.id === 'wf_runaway',
);

let out = '';
beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), 'relay-bundle-'));
  execFileSync(process.execPath, ['scripts/cli-bundle.mjs', out], {
    cwd: new URL('.', repo),
    stdio: 'ignore',
  });
}, 60_000);

/** Runs the bundle from a folder outside the repo, as `pnpm dlx` would, with no workspace. */
function relay(args: string[]): { status: number; stdout: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-dlx-'));
  try {
    const stdout = execFileSync(process.execPath, [join(out, 'relay.mjs'), ...args], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '', XDG_CONFIG_HOME: cwd },
      encoding: 'utf8',
    });
    return { status: 0, stdout };
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'status' in err && 'stdout' in err) {
      return { status: Number(err.status), stdout: String(err.stdout) };
    }
    throw err;
  }
}

describe('relay CLI bundle', () => {
  it('REQ-502: is one file with a manifest that has no dependencies, plus the licence files', () => {
    expect(readdirSync(out).sort()).toEqual([
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_NOTICES.md',
      'package.json',
      'relay.mjs',
    ]);
    const manifest: unknown = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8'));
    expect(manifest).toMatchObject({
      name: '@relay/cli',
      license: 'Apache-2.0',
      type: 'module',
      bin: { relay: 'relay.mjs' },
    });
    expect(manifest).not.toHaveProperty('dependencies');
  });

  it('REQ-502: runs outside the repo: --version, and relay test with the embedded catalog', () => {
    const version = relay(['--version']);
    expect([version.status, version.stdout.split('\n')[0]]).toEqual([
      0,
      expect.stringMatching(/^relay \d+\.\d+\.\d+ \(Apache-2\.0\)$/),
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'relay-def-'));
    writeFileSync(join(dir, 'wf.json'), JSON.stringify(runaway));
    const simulated = relay(['test', join(dir, 'wf.json')]);
    expect(simulated.status).toBe(1);
    expect(simulated.stdout).toMatch(/end failed after \d+ steps: max_steps_exceeded/);
  });
});

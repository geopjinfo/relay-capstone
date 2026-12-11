import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundledPackages, missingNotices } from '../../../scripts/cli-bundle.mjs';

const repo = new URL('../../../', import.meta.url);
const seeds: unknown = JSON.parse(
  readFileSync(new URL('pack/data/seed_workflows.json', repo), 'utf8'),
);
const field: unknown =
  typeof seeds === 'object' && seeds !== null && 'workflows' in seeds ? seeds.workflows : seeds;
const runaway: unknown = (Array.isArray(field) ? field : []).find(
  (w: unknown) => typeof w === 'object' && w !== null && 'id' in w && w.id === 'wf_runaway',
);

const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function bundle(outDir: string): { status: number; stderr: string } {
  try {
    execFileSync(process.execPath, ['scripts/cli-bundle.mjs', outDir], {
      cwd: new URL('.', repo),
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
    });
    return { status: 0, stderr: '' };
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'status' in err && 'stderr' in err) {
      return { status: Number(err.status), stderr: String(err.stderr) };
    }
    throw err;
  }
}

let out = '';
beforeAll(() => {
  out = tempDir('relay-bundle-');
  expect(bundle(out).status).toBe(0);
}, 60_000);

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Runs the bundle from a folder outside the repo, as `pnpm dlx` would, with no workspace. */
function relay(args: string[]): { status: number; stdout: string } {
  const cwd = tempDir('relay-dlx-');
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
    // The bundle carries its licence files, so it points at them, not at the repo (#264).
    expect(version.stdout).toContain('LICENSE, NOTICE and THIRD_PARTY_NOTICES.md beside relay.mjs');
    expect(version.stdout).not.toContain('github.com');
    const dir = tempDir('relay-def-');
    writeFileSync(join(dir, 'wf.json'), JSON.stringify(runaway));
    const simulated = relay(['test', join(dir, 'wf.json')]);
    expect(simulated.status).toBe(1);
    expect(simulated.stdout).toMatch(/end failed after \d+ steps: max_steps_exceeded/);
  });

  it('REQ-502: pnpm pack in the bundle folder makes a tarball with the bin and licences', () => {
    const packed = execFileSync('pnpm', ['pack', '--json'], { cwd: out, encoding: 'utf8' });
    const info: unknown = JSON.parse(packed);
    const files =
      typeof info === 'object' && info !== null && 'files' in info && Array.isArray(info.files)
        ? info.files.map((f: unknown) =>
            typeof f === 'object' && f !== null && 'path' in f ? String(f.path) : '',
          )
        : [];
    expect(files.sort()).toEqual([
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_NOTICES.md',
      'package.json',
      'relay.mjs',
    ]);
    expect(readFileSync(join(out, 'relay.mjs'), 'utf8').startsWith('#!/usr/bin/env node')).toBe(
      true,
    );
  }, 60_000);

  it('REQ-502: refuses an output folder that holds anything but an earlier bundle', () => {
    const victim = tempDir('relay-victim-');
    mkdirSync(join(victim, 'keep'));
    writeFileSync(join(victim, 'keep', 'notes.txt'), 'mine');
    const refused = bundle(victim);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/holds files that aren't a relay bundle \(keep\)/);
    expect(readFileSync(join(victim, 'keep', 'notes.txt'), 'utf8')).toBe('mine');
    const file = join(victim, 'afile');
    writeFileSync(file, 'mine');
    expect(bundle(file).stderr).toMatch(/exists and is not a folder/);
    expect(readFileSync(file, 'utf8')).toBe('mine');
  });

  it('REQ-502: a folder with only a manifest or licence files is not an earlier bundle', () => {
    const lookalike = tempDir('relay-lookalike-');
    writeFileSync(join(lookalike, 'package.json'), '{"name":"mine"}');
    writeFileSync(join(lookalike, 'LICENSE'), 'mine');
    const refused = bundle(lookalike);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/isn't an earlier relay bundle \(no relay\.mjs\)/);
    expect(readFileSync(join(lookalike, 'package.json'), 'utf8')).toBe('{"name":"mine"}');
  });

  it('REQ-502: refuses a folder inside the checkout unless it is under a dist folder', () => {
    const inside = join(fileURLToPath(repo), 'tmp-cli-bundle-test');
    const refused = bundle(inside);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/inside the checkout but not under a dist folder/);
    expect(existsSync(inside)).toBe(false);
  });

  it('REQ-485, REQ-502: every package the bundle inlines must have a third-party notice', () => {
    const metafile = {
      inputs: {
        'apps/cli/src/main.ts': {},
        'packages/contract/src/index.ts': {},
        'node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/index.js': {},
        'node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/lib/a.js': {},
        'node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/lib/b.js': {},
      },
    };
    expect(bundledPackages(metafile)).toEqual(['@scope/pkg', 'yaml']);
    const notices = '# Third-party notices\n\n## yaml 2.9.1\n\nLicence: ISC\n';
    expect(missingNotices(['@scope/pkg', 'yaml'], notices)).toEqual(['@scope/pkg']);
  });
});

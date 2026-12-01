import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_LICENCES,
  allowed,
  collect,
  PLATFORM_BINARY,
  refused,
  render,
  stale,
  type LicenceEntry,
} from '../../../scripts/third-party-notices.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (path: string): string => readFileSync(`${root}/${path}`, 'utf8');

const entry = (name: string, over: Partial<LicenceEntry> = {}): LicenceEntry => ({
  name,
  versions: ['1.0.0'],
  // No such directory, so no licence file is found.
  paths: [`/nonexistent/${name}`],
  ...over,
});

describe('licence and notices (REQ-485)', () => {
  it('REQ-485: LICENSE is the Apache License 2.0 text, unchanged', () => {
    const licence = read('LICENSE');
    expect(licence).toMatch(/^\s+Apache License\n\s+Version 2\.0, January 2004\n/);
    expect(licence).toContain('END OF TERMS AND CONDITIONS');
    // The canonical text from apache.org is 202 lines.
    expect(licence.split('\n')).toHaveLength(203);
    expect(read('package.json')).toMatch(/"license": "Apache-2\.0"/);
  });

  it('REQ-485: NOTICE names the copyright holder and keeps pack/ outside Apache-2.0', () => {
    const notice = read('NOTICE');
    expect(notice).toMatch(/^Relay\nCopyright 2026 George Joseph\n/);
    expect(notice).toContain('https://github.com/airtribe-projects/relay-capstone');
    expect(notice).toMatch(/carries no licence/);
    expect(notice).toMatch(/pack\/ is not covered by the Apache License, Version 2\.0/);
    expect(notice).toContain('THIRD_PARTY_NOTICES.md');
  });

  it('REQ-485: entries are sorted by name then licence, without Relay or per-platform binaries', () => {
    const packages = collect({
      MIT: [entry('zeta'), entry('@relay/engine'), entry('@node-rs/argon2-linux-x64-gnu')],
      'Apache-2.0': [entry('alpha', { versions: ['10.0.0', '9.0.0'], homepage: 'https://a.test' })],
      ISC: [entry('glob', { versions: ['10.5.0'] })],
      'BlueOak-1.0.0': [entry('glob', { versions: ['13.0.7'] })],
    });
    const shown = packages.filter((p) => !p.platform);
    expect(shown.map((p) => [p.name, p.versions, p.licence, p.homepage])).toEqual([
      ['alpha', ['9.0.0', '10.0.0'], 'Apache-2.0', 'https://a.test'],
      ['glob', ['13.0.7'], 'BlueOak-1.0.0', null],
      ['glob', ['10.5.0'], 'ISC', null],
      ['zeta', ['1.0.0'], 'MIT', null],
    ]);
    expect(packages.find((p) => p.platform)?.name).toBe('@node-rs/argon2-linux-x64-gnu');
    expect(render(packages, '')).not.toContain('argon2-linux');
    for (const name of ['@node-rs/argon2-darwin-arm64', '@esbuild/linux-x64']) {
      expect(PLATFORM_BINARY.test(name)).toBe(true);
    }
    for (const name of ['@node-rs/argon2', 'linux-tools-helper', 'systeminformation']) {
      expect(PLATFORM_BINARY.test(name)).toBe(false);
    }
  });

  it('REQ-485: a licence Apache-2.0 cannot ship beside is refused by name, platform binaries too', () => {
    const packages = collect({
      MIT: [entry('fine')],
      '(MIT OR GPL-3.0-only)': [entry('dual')],
      'MIT AND ISC': [entry('both')],
      'GPL-3.0-only': [entry('copyleft')],
      'AGPL-3.0': [entry('network-copyleft')],
      'LGPL-3.0-or-later': [entry('@img/sharp-libvips-linux-x64')],
      'MIT AND GPL-2.0-only': [entry('half')],
    });
    expect(refused(packages)).toEqual([
      '@img/sharp-libvips-linux-x64@1.0.0: LGPL-3.0-or-later',
      'copyleft@1.0.0: GPL-3.0-only',
      'half@1.0.0: MIT AND GPL-2.0-only',
      'network-copyleft@1.0.0: AGPL-3.0',
    ]);
    expect(ALLOWED_LICENCES).not.toContain('GPL-3.0-only');
    expect(allowed('(MIT OR Apache-2.0)')).toBe(true);
  });

  it('REQ-485: each installed version is read, and versions with the same files share a block', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notices-'));
    const pkg = (version: string, licence: string, notice?: string): string => {
      const path = join(dir, version);
      mkdirSync(path);
      writeFileSync(join(path, 'LICENSE-MIT.txt'), licence);
      if (notice !== undefined) writeFileSync(join(path, 'NOTICE'), notice);
      return path;
    };
    const [one, two, three] = [
      pkg('1', 'Copyright 2019 A'),
      pkg('2', 'Copyright 2019 A'),
      pkg('3', 'Copyright 2024 B'),
    ];
    const [p] = collect({
      MIT: [entry('multi', { versions: ['1.0.0', '2.0.0', '3.0.0'], paths: [one, two, three] })],
    });
    expect(p?.blocks).toEqual([
      { versions: ['1.0.0', '2.0.0'], text: 'Copyright 2019 A', notice: null },
      { versions: ['3.0.0'], text: 'Copyright 2024 B', notice: null },
    ]);
    const text = render(p === undefined ? [] : [p], '');
    expect(text).toContain('Version 1.0.0, 2.0.0: Licence file');
    expect(text).toContain('Version 3.0.0: Licence file');
  });

  it('REQ-485: an Apache-2.0 package shows only its NOTICE and what its licence file adds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notices-'));
    const licence = read('LICENSE');
    const filled = licence.replace(
      'Copyright [yyyy] [name of copyright owner]',
      'Copyright 2015 S',
    );
    const braces = licence.replace(/\[(yyyy|name of copyright owner)\]/g, '{$1}');
    const paths = ['std', 'braces', 'filled'].map((name, i) => {
      const path = join(dir, name);
      mkdirSync(path);
      writeFileSync(join(path, 'LICENSE'), [licence, braces, filled][i] ?? '');
      return path;
    });
    writeFileSync(join(paths[0] ?? '', 'NOTICE'), 'Std\nCopyright Someone');
    const packages = collect(
      {
        'Apache-2.0': [
          entry('a-std', { paths: [paths[0] ?? ''] }),
          entry('b-braces', { paths: [paths[1] ?? ''] }),
          entry('c-filled', { paths: [paths[2] ?? ''] }),
        ],
      },
      licence,
    );
    expect(packages.map((p) => p.blocks[0]?.text ?? null)).toEqual([
      null,
      null,
      expect.stringMatching(/^APPENDIX[\s\S]*Copyright 2015 S/),
    ]);
    const text = render(packages, '2026-12-01');
    expect(text).toContain('Copyright Someone');
    expect(text).not.toContain('TERMS AND CONDITIONS FOR USE');
    expect(text).not.toContain('ships no licence file');
  });

  it("REQ-485: the file has a vetted header and counts, and a backtick can't close the fence", () => {
    const packages = collect({ MIT: [entry('mit-pkg')], ISC: [entry('isc-pkg')] });
    const [mit] = packages.filter((p) => p.licence === 'MIT');
    if (mit?.blocks[0] !== undefined) mit.blocks[0].text = 'MIT License\n``` not a fence end';
    const text = render(packages, '2026-12-01');
    expect(text.split('\n')[0]).toBe('<!-- doc: vetted 2026-12-01 -->');
    expect(text).toContain('2 entries: ISC 1, MIT 1.');
    expect(text).toContain('````text\nMIT License\n``` not a fence end\n````');
    expect(text).toContain('The package ships no licence file');
  });

  it('REQ-485: --check ignores the vetted date and fails on any other difference', () => {
    const packages = collect({ MIT: [entry('one')] });
    const file = render(packages, '2026-01-01');
    expect(stale(file, packages)).toBe(false);
    expect(stale(file.replace('one 1.0.0', 'one 1.0.1'), packages)).toBe(true);
    expect(stale('', packages)).toBe(true);
  });

  // Needs pnpm on PATH and an installed node_modules, as every test run here has.
  it('REQ-485: THIRD_PARTY_NOTICES.md is current with the installed production dependencies', () => {
    const out = execFileSync('node', ['scripts/third-party-notices.mjs', '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(out).toMatch(/is current \(\d+ entries\)/);
  });
});

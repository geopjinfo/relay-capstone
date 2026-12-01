import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_LICENCES,
  collect,
  PLATFORM_BINARY,
  refused,
  render,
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

  it('REQ-485: packages are sorted, one per name, without Relay or per-platform binaries', () => {
    const packages = collect({
      MIT: [entry('zeta'), entry('@relay/engine'), entry('@node-rs/argon2-linux-x64-gnu')],
      'Apache-2.0': [entry('alpha', { versions: ['2.0.0', '1.0.0'], homepage: 'https://a.test' })],
    });
    expect(packages.map((p) => [p.name, p.versions, p.licence, p.homepage])).toEqual([
      ['alpha', ['1.0.0', '2.0.0'], 'Apache-2.0', 'https://a.test'],
      ['zeta', ['1.0.0'], 'MIT', null],
    ]);
    expect(PLATFORM_BINARY.test('@node-rs/argon2-darwin-arm64')).toBe(true);
    expect(PLATFORM_BINARY.test('@node-rs/argon2')).toBe(false);
  });

  it('REQ-485: a licence Apache-2.0 cannot ship beside is refused by name', () => {
    const packages = collect({
      MIT: [entry('fine')],
      'GPL-3.0-only': [entry('copyleft')],
      'AGPL-3.0': [entry('network-copyleft')],
    });
    expect(refused(packages)).toEqual([
      'copyleft@1.0.0: GPL-3.0-only',
      'network-copyleft@1.0.0: AGPL-3.0',
    ]);
    expect(ALLOWED_LICENCES).not.toContain('GPL-3.0-only');
  });

  it("REQ-485: each package shows its licence file, Apache-2.0 ones their NOTICE, and a backtick can't close the fence", () => {
    const text = render(
      [
        {
          name: 'mit-pkg',
          versions: ['1.0.0'],
          licence: 'MIT',
          homepage: null,
          text: 'MIT License\n``` not a fence end',
          notice: null,
        },
        {
          name: 'apache-pkg',
          versions: ['2.0.0'],
          licence: 'Apache-2.0',
          homepage: 'https://apache.test',
          text: 'Apache License ... long text',
          notice: 'Apache Pkg\nCopyright Someone',
        },
      ],
      '2026-12-01',
    );
    expect(text.split('\n')[0]).toBe('<!-- doc: vetted 2026-12-01 -->');
    expect(text).toContain('2 packages: Apache-2.0 1, MIT 1.');
    expect(text).toContain('````text\nMIT License\n``` not a fence end\n````');
    // The Apache text lives once, in LICENSE; the package's own NOTICE is kept.
    expect(text).not.toContain('long text');
    expect(text).toContain('Copyright Someone');
  });

  it('REQ-485: THIRD_PARTY_NOTICES.md is current with the installed production dependencies', () => {
    const out = execFileSync('node', ['scripts/third-party-notices.mjs', '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(out).toMatch(/is current \(\d+ packages\)/);
  });
});

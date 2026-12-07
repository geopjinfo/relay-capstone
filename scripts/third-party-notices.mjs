// pnpm notices [--check] (REQ-485): writes THIRD_PARTY_NOTICES.md from the production
// dependencies pnpm installed, with each package's own licence and NOTICE files, and refuses a
// licence that isn't on the list Apache-2.0 can ship beside. --check exits 1 when the file is
// stale. No new dependency: `pnpm licenses list` reads node_modules, so it runs offline.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Licences Relay may ship beside Apache-2.0: permissive ones, plus OFL-1.1, which lets fonts be
 * bundled with software as long as they aren't sold on their own (today only the console's
 * fonts use it). An SPDX `OR` expression passes when one side is here, an `AND` when all are.
 */
export const ALLOWED_LICENCES = [
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'OFL-1.1',
  'Unlicense',
];

/** `LICENSE`, `LICENCE.md`, `LICENSE-MIT.txt`, `COPYING`: the files a package's licence is in. */
const FILE_NAMES = /^(licen[cs]e|copying)([-._][\w.-]+)?$/i;
const NOTICE_NAMES = /^notice([-._][\w.-]+)?$/i;
/**
 * `@node-rs/argon2-linux-x64-gnu`, `@esbuild/darwin-arm64` and the like: a prebuilt binary for
 * one platform. A package whose package.json names a single `os` counts too.
 */
export const PLATFORM_BINARY =
  /(^|[-/])(linux|darwin|win32|freebsd|openbsd|netbsd|sunos|aix|android|openharmony)-(x64|arm64|arm|ia32|x86|riscv64|ppc64|s390x|loong64|mips64el|universal)\b/;
const END_OF_TERMS = 'END OF TERMS AND CONDITIONS';

/** Whitespace-insensitive, so a reflowed copy of the same text compares equal. */
const normalise = (text) => text.replace(/\s+/g, ' ').trim();

/** The first file in a package directory whose name matches (an exact LICENSE first), or null. */
function fileIn(dir, pattern) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((f) => pattern.test(f));
  const name = names.sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
  return name === undefined ? null : readFileSync(join(dir, name), 'utf8').trim();
}

/**
 * True when the package's own package.json limits it to one operating system (and at most one
 * CPU): a prebuilt binary. A package listing several systems is an ordinary package.
 */
function platformOnly(dir) {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return false;
  const { os, cpu } = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(os) && os.length === 1 && (!Array.isArray(cpu) || cpu.length === 1);
}

/**
 * What an Apache-2.0 package's licence file adds to `LICENSE`: nothing when it is the standard
 * text, the part after the terms when that differs (a filled-in copyright line, a bundled
 * licence), the whole file when it isn't the standard text at all.
 */
function apacheExtra(text, canonical) {
  if (text === null || canonical === null) return text;
  const at = text.indexOf(END_OF_TERMS);
  if (at === -1) return text;
  // The appendix's placeholders are written `[yyyy]` or `{yyyy}`; either is the standard text.
  const tail = (t) =>
    normalise(t.slice(t.indexOf(END_OF_TERMS) + END_OF_TERMS.length)).replace(
      /[[{][^\]}]*[\]}]/g,
      '_',
    );
  return tail(text) === tail(canonical) ? null : text.slice(at + END_OF_TERMS.length).trim();
}

const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/**
 * Packages from `pnpm licenses list --json --prod`, one entry per name and licence (a package
 * can change licence between majors), sorted by name then licence. Each installed version's
 * licence and NOTICE files are read, and versions with the same files share one block. Relay's
 * own workspace packages are left out; platform binaries are kept but marked, so their licence
 * is still checked while the rendered file doesn't depend on the machine.
 */
export function collect(listing, canonicalApache = null) {
  const packages = [];
  for (const [licence, entries] of Object.entries(listing)) {
    for (const p of entries) {
      if (p.name.startsWith('@relay/')) continue;
      const blocks = [];
      p.versions.forEach((version, i) => {
        const dir = p.paths[i] ?? p.paths[0] ?? '';
        const raw = fileIn(dir, FILE_NAMES);
        const text = licence === 'Apache-2.0' ? apacheExtra(raw, canonicalApache) : raw;
        const notice = fileIn(dir, NOTICE_NAMES);
        const same = blocks.find((b) => b.text === text && b.notice === notice);
        if (same === undefined) blocks.push({ versions: [version], text, notice });
        else same.versions.push(version);
      });
      for (const b of blocks) b.versions.sort(byVersion);
      blocks.sort((a, b) => byVersion(a.versions[0] ?? '', b.versions[0] ?? ''));
      packages.push({
        name: p.name,
        versions: [...p.versions].sort(byVersion),
        licence,
        homepage: p.homepage ?? null,
        platform: PLATFORM_BINARY.test(p.name) || p.paths.some(platformOnly),
        blocks,
      });
    }
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return packages.sort((a, b) => order(a.name, b.name) || order(a.licence, b.licence));
}

/** Whether an SPDX licence or simple `OR` / `AND` expression is on the allow-list. */
export function allowed(expression) {
  const bare = expression.replace(/[()]/g, '').trim();
  if (/ OR /i.test(bare)) return bare.split(/ OR /i).some((t) => allowed(t));
  if (/ AND /i.test(bare)) return bare.split(/ AND /i).every((t) => allowed(t));
  return ALLOWED_LICENCES.includes(bare);
}

/** Licences in use that aren't allowed, with the packages that carry them, platform ones too. */
export function refused(packages) {
  return packages
    .filter((p) => !allowed(p.licence))
    .map((p) => `${p.name}@${p.versions.join(', ')}: ${p.licence}`);
}

const fence = (text) => {
  // A fence longer than any backtick run inside, so a licence can't close it early.
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(longest + 1);
  return `${f}text\n${text}\n${f}`;
};

/** The notices file, without platform binaries (each is its parent package, under its licence). */
export function render(packages, date) {
  const shown = packages.filter((p) => !p.platform);
  const counts = new Map();
  for (const p of shown) counts.set(p.licence, (counts.get(p.licence) ?? 0) + 1);
  const lines = [
    `<!-- doc: vetted ${date} -->`,
    '# Third-party notices',
    '',
    'Relay ships with the open-source packages below, each under its own licence. This file is generated by `pnpm notices` from the production dependencies installed from `pnpm-lock.yaml`; do not edit it by hand. Relay itself is Apache-2.0 (see `LICENSE` and `NOTICE`).',
    '',
    `${String(shown.length)} entries: ${[...counts]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([l, n]) => `${l} ${String(n)}`)
      .join(', ')}.`,
    '',
    'The Apache License 2.0 text is in `LICENSE`. An Apache-2.0 package below shows its own `NOTICE` file when it has one, and whatever its licence file adds to the standard text. A package listed twice changed licence between the versions installed.',
  ];
  for (const p of shown) {
    lines.push('', `## ${p.name} ${p.versions.join(', ')}`, '', `Licence: ${p.licence}`);
    if (p.homepage !== null) lines.push(`Source: ${p.homepage}`);
    const apache = p.licence === 'Apache-2.0';
    for (const b of p.blocks) {
      const label = p.blocks.length > 1 ? `Version ${b.versions.join(', ')}: ` : '';
      if (b.notice !== null) lines.push('', `${label}NOTICE`, '', fence(b.notice));
      if (b.text !== null) lines.push('', `${label}Licence file`, '', fence(b.text));
      else if (!apache && b.notice === null) {
        lines.push(
          '',
          `${label}The package ships no licence file; its package.json declares the licence above.`,
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Everything after the header line, so a check ignores the vetted date. */
const body = (text) => text.slice(text.indexOf('\n') + 1);

/** True when the committed file differs from what the installed packages would give. */
export function stale(current, packages) {
  return body(current) !== body(render(packages, ''));
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const listing = JSON.parse(
    execFileSync('pnpm', ['licenses', 'list', '--json', '--prod'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const packages = collect(listing, readFileSync(join(root, 'LICENSE'), 'utf8'));
  const bad = refused(packages);
  if (bad.length > 0) {
    console.error(`Licences Relay can't ship under Apache-2.0:\n  ${bad.join('\n  ')}`);
    process.exit(1);
  }
  const path = join(root, 'THIRD_PARTY_NOTICES.md');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const count = packages.filter((p) => !p.platform).length;
  if (process.argv.includes('--check')) {
    if (stale(current, packages)) {
      console.error('THIRD_PARTY_NOTICES.md is stale: run pnpm notices and commit it.');
      process.exit(1);
    }
    console.log(`THIRD_PARTY_NOTICES.md is current (${String(count)} entries).`);
    return;
  }
  const date = new Date().toISOString().slice(0, 10);
  // Unchanged content keeps its vetted date, so a re-run doesn't churn the file.
  writeFileSync(path, stale(current, packages) ? render(packages, date) : current);
  console.log(`Wrote THIRD_PARTY_NOTICES.md (${String(count)} entries).`);
}

// Compared as file URLs of the real path, so a space or a symlink in the path still runs main.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) main();

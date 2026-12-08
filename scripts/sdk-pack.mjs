// @relay/sdk as a tarball for projects outside this repo (REQ-503, D-1594): the compiled
// JavaScript and type declarations, a manifest without the workspace's source condition, the
// README and the licence files, packed by `pnpm pack`.
// Usage: pnpm sdk:pack [outDir]   (default dist/sdk)
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const sdkDir = join(repo, 'packages', 'sdk');
const TARBALL = /^relay-sdk-.*\.tgz$/;

// Unlike the repo's NOTICE, nothing from pack/ is in the tarball, and openapi-fetch is
// installed beside it under its own licence rather than copied in.
const NOTICE = `Relay TypeScript SDK
Copyright 2026 George Joseph

This product is licensed under the Apache License, Version 2.0 (see LICENSE).

At runtime it depends on openapi-fetch (MIT licence), which a package manager
installs as a separate package with its own licence file. No third-party code is
copied into this package.
`;

/** Only an empty folder or one holding earlier tarballs is written to, so `.` can't be cleared. */
function prepareOutDir(outDir) {
  let stat;
  try {
    stat = statSync(outDir);
  } catch {
    mkdirSync(outDir, { recursive: true });
    return;
  }
  if (!stat.isDirectory()) throw new Error(`${outDir} exists and is not a folder`);
  const foreign = readdirSync(outDir).filter((n) => !TARBALL.test(n));
  if (foreign.length > 0) {
    throw new Error(
      `${outDir} holds files that aren't sdk tarballs (${foreign.slice(0, 3).join(', ')}); pick an empty folder`,
    );
  }
  for (const name of readdirSync(outDir)) rmSync(join(outDir, name), { force: true });
}

/** The published shape: no `@relay/source` condition (src isn't shipped), no workspace fields. */
export function packedManifest(pkg) {
  return {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    type: 'module',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
    types: './dist/index.d.ts',
    files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
    sideEffects: false,
    engines: { node: '>=22' },
    repository: {
      type: 'git',
      url: 'git+https://github.com/geopjinfo/relay-capstone.git',
      directory: 'packages/sdk',
    },
    dependencies: pkg.dependencies,
  };
}

export function packSdk(outDir = join(repo, 'dist', 'sdk')) {
  const pkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
  prepareOutDir(outDir);
  const stage = mkdtempSync(join(tmpdir(), 'relay-sdk-stage-'));
  try {
    // A fresh compile into the stage, so a stale file in packages/sdk/dist can't ship, and no
    // source maps, which would point at src/ that isn't shipped.
    const tsc = createRequire(join(repo, 'package.json')).resolve('typescript/bin/tsc');
    execFileSync(
      process.execPath,
      [
        tsc,
        '-p',
        join(sdkDir, 'tsconfig.json'),
        '--outDir',
        join(stage, 'dist'),
        '--composite',
        'false',
        '--incremental',
        'false',
        '--sourceMap',
        'false',
      ],
      { stdio: 'inherit' },
    );
    copyFileSync(join(sdkDir, 'README.md'), join(stage, 'README.md'));
    copyFileSync(join(repo, 'LICENSE'), join(stage, 'LICENSE'));
    writeFileSync(join(stage, 'NOTICE'), NOTICE);
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(packedManifest(pkg), null, 2)}\n`);
    // The stage sits outside the workspace, so pnpm packs it as a plain package.
    execFileSync('pnpm', ['pack', '--pack-destination', outDir], {
      cwd: stage,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const tarball = readdirSync(outDir).find((n) => TARBALL.test(n));
  if (tarball === undefined) throw new Error('pnpm pack wrote no tarball');
  return join(outDir, tarball);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const tarball = packSdk(process.argv[2] === undefined ? undefined : resolve(process.argv[2]));
    process.stdout.write(`packed ${tarball}\n`);
  } catch (err) {
    process.stderr.write(`sdk:pack: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

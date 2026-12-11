// The relay CLI as one file for `pnpm dlx` (REQ-502, D-745): every workspace package and
// dependency inlined, the CLI's manifest and the pack catalog embedded, beside that manifest and
// the licence files the bundle carries.
// Usage: pnpm cli:bundle [outDir]   (default apps/cli/dist/bundle)
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const repo = fileURLToPath(new URL('..', import.meta.url));
const cliDir = join(repo, 'apps', 'cli');
const cliSrc = join(cliDir, 'src') + sep;
const LICENCE_FILES = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'];
const BUNDLE_FILES = new Set(['relay.mjs', 'package.json', ...LICENCE_FILES]);

/**
 * Only an empty folder or an earlier bundle (with the tarball `pnpm pack` leaves there) is
 * overwritten, so a mistyped `pnpm cli:bundle .` can't delete the checkout.
 */
function prepareOutDir(outDir) {
  // Inside the checkout only dist/ is git-ignored, so anywhere else the bundle could be committed.
  const inRepo = relative(repo, outDir);
  if (!inRepo.startsWith('..') && !inRepo.split(sep).includes('dist')) {
    throw new Error(
      `${outDir} is inside the checkout but not under a dist folder; pick one that is, or a folder outside the repo`,
    );
  }
  let stat;
  try {
    stat = statSync(outDir);
  } catch {
    mkdirSync(outDir, { recursive: true });
    return;
  }
  if (!stat.isDirectory()) throw new Error(`${outDir} exists and is not a folder`);
  const foreign = readdirSync(outDir).filter(
    (n) => !BUNDLE_FILES.has(n) && !/^relay-cli-.*\.tgz$/.test(n),
  );
  if (foreign.length > 0) {
    throw new Error(
      `${outDir} holds files that aren't a relay bundle (${foreign.slice(0, 3).join(', ')}); pick an empty folder`,
    );
  }
  const names = readdirSync(outDir);
  // A manifest or licence files alone could be anyone's; an earlier bundle has its relay.mjs.
  if (names.length > 0 && !names.includes('relay.mjs')) {
    throw new Error(`${outDir} isn't an earlier relay bundle (no relay.mjs); pick an empty folder`);
  }
  for (const name of names) rmSync(join(outDir, name), { force: true });
}

/** The npm packages esbuild inlined, by name, from its metafile's input paths. */
export function bundledPackages(metafile) {
  const names = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.lastIndexOf('node_modules/');
    if (at === -1) continue;
    const parts = input.slice(at + 'node_modules/'.length).split('/');
    names.add(parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]);
  }
  return [...names].sort();
}

/** Those of `names` with no `## <name> ` heading in THIRD_PARTY_NOTICES.md. */
export function missingNotices(names, notices) {
  const listed = new Set(
    notices
      .split('\n')
      .filter((line) => line.startsWith('## '))
      .map((line) => line.slice(3).split(' ')[0]),
  );
  return names.filter((name) => !listed.has(name));
}

/** Replaces src/embedded.ts with the manifest and catalog, so the bundle reads no file. */
function embedFiles(pkg) {
  const catalog = JSON.parse(readFileSync(join(repo, 'pack/data/node_catalog.json'), 'utf8'));
  const contents = [
    `export function cliPackageJson() { return ${JSON.stringify(pkg)}; }`,
    `export function packCatalogJson() { return ${JSON.stringify(catalog)}; }`,
    'export function bundled() { return true; }',
  ].join('\n');
  return {
    name: 'relay-embedded',
    setup(build) {
      // Only the CLI's own import: a dependency's ./embedded.js stays what it is.
      build.onResolve({ filter: /^\.\/embedded\.js$/ }, (args) =>
        args.importer.startsWith(cliSrc)
          ? { path: 'embedded', namespace: 'relay-embedded' }
          : undefined,
      );
      build.onLoad({ filter: /.*/, namespace: 'relay-embedded' }, () => ({
        contents,
        loader: 'js',
      }));
    },
  };
}

export async function bundleCli(outDir = join(cliDir, 'dist', 'bundle')) {
  const pkg = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    description: 'The relay CLI: validate, test, deploy and run Relay workflows',
    license: pkg.license,
    type: 'module',
    bin: { relay: 'relay.mjs' },
    engines: { node: '>=22' },
  };
  prepareOutDir(outDir);
  const built = await esbuild.build({
    entryPoints: [join(cliDir, 'src/main.ts')],
    outfile: join(outDir, 'relay.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Workspace packages export their TypeScript under this condition, so no prior tsc build.
    conditions: ['@relay/source'],
    // Bundled CommonJS dependencies call require; an ES module has none of its own.
    banner: {
      js: "import { createRequire as relayRequire } from 'node:module';\nconst require = relayRequire(import.meta.url);",
    },
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    plugins: [embedFiles(manifest)],
  });
  // The bundle ships THIRD_PARTY_NOTICES.md for what it inlines, so each package must be in it.
  const missing = missingNotices(
    bundledPackages(built.metafile),
    readFileSync(join(repo, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
  );
  if (missing.length > 0) {
    throw new Error(
      `THIRD_PARTY_NOTICES.md has no entry for ${missing.join(', ')}; run pnpm notices`,
    );
  }
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const name of LICENCE_FILES) {
    copyFileSync(join(repo, name), join(outDir, name));
  }
  return outDir;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const out = await bundleCli(
      process.argv[2] === undefined ? undefined : resolve(process.argv[2]),
    );
    process.stdout.write(`bundled ${join(out, 'relay.mjs')}\n`);
  } catch (err) {
    process.stderr.write(`cli:bundle: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

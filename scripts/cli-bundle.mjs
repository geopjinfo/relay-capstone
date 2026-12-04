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
import { join, resolve, sep } from 'node:path';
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
  let stat;
  try {
    stat = statSync(outDir);
  } catch {
    mkdirSync(outDir, { recursive: true });
    return;
  }
  if (!stat.isDirectory()) throw new Error(`${outDir} exists and is not a folder`);
  const foreign = readdirSync(outDir).filter((n) => !BUNDLE_FILES.has(n) && !n.endsWith('.tgz'));
  if (foreign.length > 0) {
    throw new Error(
      `${outDir} holds files that aren't a relay bundle (${foreign.slice(0, 3).join(', ')}); pick an empty folder`,
    );
  }
  for (const name of readdirSync(outDir)) rmSync(join(outDir, name), { force: true });
}

/** Replaces src/embedded.ts with the manifest and catalog, so the bundle reads no file. */
function embedFiles(pkg) {
  const catalog = JSON.parse(readFileSync(join(repo, 'pack/data/node_catalog.json'), 'utf8'));
  const contents = [
    `export function cliPackageJson() { return ${JSON.stringify(pkg)}; }`,
    `export function packCatalogJson() { return ${JSON.stringify(catalog)}; }`,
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
  await esbuild.build({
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
    // Keep bundled packages' licence comments inside the one file too.
    legalComments: 'eof',
    logLevel: 'warning',
    plugins: [embedFiles(manifest)],
  });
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

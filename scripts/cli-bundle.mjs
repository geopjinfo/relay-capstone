// The relay CLI as one file for `pnpm dlx` (REQ-502, D-745): every workspace package and
// dependency inlined, the package.json and pack catalog embedded, beside a manifest with no
// dependencies and the licence files the bundle carries.
// Usage: pnpm cli:bundle [outDir]   (default apps/cli/dist/bundle)
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const repo = fileURLToPath(new URL('..', import.meta.url));
const cliDir = join(repo, 'apps', 'cli');

/** Replaces src/embedded.ts with the contents of the files it would read. */
function embedFiles(pkg) {
  const catalog = JSON.parse(readFileSync(join(repo, 'pack/data/node_catalog.json'), 'utf8'));
  const contents = [
    `export function cliPackageJson() { return ${JSON.stringify(pkg)}; }`,
    `export function packCatalogJson() { return ${JSON.stringify(catalog)}; }`,
  ].join('\n');
  return {
    name: 'relay-embedded',
    setup(build) {
      build.onResolve({ filter: /^\.\/embedded\.js$/ }, () => ({
        path: 'embedded',
        namespace: 'relay-embedded',
      }));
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
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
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
    legalComments: 'none',
    logLevel: 'warning',
    plugins: [embedFiles(manifest)],
  });
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    copyFileSync(join(repo, name), join(outDir, name));
  }
  return outDir;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await bundleCli(process.argv[2] === undefined ? undefined : resolve(process.argv[2]));
  process.stdout.write(`bundled ${join(out, 'relay.mjs')}\n`);
}

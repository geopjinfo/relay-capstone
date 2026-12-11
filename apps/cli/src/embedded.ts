import { readFileSync } from 'node:fs';

// Files the CLI reads at run time. The single-file bundle (REQ-502) replaces this module with
// their contents, so `pnpm dlx` needs neither the repo nor the package folder.

/** The CLI's own package.json, one level above both src/ and dist/. */
export function cliPackageJson(): unknown {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
}

/** The pack catalog the api loads at start-up; the CLI sits three levels below the repo root. */
export function packCatalogJson(): unknown {
  return JSON.parse(
    readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  );
}

/** False here; the bundle, which carries its licence files beside relay.mjs, answers true. */
export function bundled(): boolean {
  return false;
}

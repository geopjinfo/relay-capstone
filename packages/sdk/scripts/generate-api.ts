import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import openapiTS, { astToString } from 'openapi-typescript';
import { format, resolveConfig, version as prettierVersion } from 'prettier';

// Writes src/generated/api.ts from the production OpenAPI document, with a stamp of what it was
// made from (REQ-228, D-1900). `pnpm openapi:update` runs it; the unit test only reads the stamp.

export const DOC = new URL('../../../apps/api/openapi.production.json', import.meta.url);
export const OUT = new URL('../src/generated/api.ts', import.meta.url);
export const HEADER =
  '// Generated from apps/api/openapi.production.json by openapi-typescript. Do not edit:\n' +
  '// run `pnpm openapi:update` after a route change (REQ-228).\n';
export const STAMP = /^\/\/ Stamp: source ([0-9a-f]{64}), body ([0-9a-f]{64})\.\n\n/;
const OPTIONS = { alphabetize: true } as const;

export const sha256 = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex');

async function formatOptions(): Promise<Record<string, unknown>> {
  const options = await resolveConfig(fileURLToPath(OUT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for the generated client');
  return { ...options };
}

/**
 * What decides the generated text: the document's bytes, the generator and Prettier versions,
 * their options and the header. Any change to one of them changes the stamp.
 */
export async function sourceStamp(): Promise<string> {
  const manifest = createRequire(import.meta.url).resolve('openapi-typescript/package.json');
  const generator: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
  const version: unknown =
    typeof generator === 'object' && generator !== null
      ? Reflect.get(generator, 'version')
      : undefined;
  const recipe = JSON.stringify({
    generator: version,
    prettier: prettierVersion,
    options: OPTIONS,
    format: await formatOptions(),
    header: HEADER,
  });
  return sha256(Buffer.concat([Buffer.from(recipe), readFileSync(DOC)]));
}

export async function generate(): Promise<string> {
  const ast = await openapiTS(DOC, OPTIONS);
  const body = await format(astToString(ast), { ...(await formatOptions()), parser: 'typescript' });
  return `${HEADER}// Stamp: source ${await sourceStamp()}, body ${sha256(body)}.\n\n${body}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env['CI'] !== undefined) throw new Error('regenerate locally, then commit the file');
  writeFileSync(OUT, await generate());
}

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import openapiTS, { astToString } from 'openapi-typescript';
import { format, resolveConfig, version as prettierVersion } from 'prettier';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { paths } from '../../src/generated/api.js';

const DOC = new URL('../../../../apps/api/openapi.production.json', import.meta.url);
const OUT = new URL('../../src/generated/api.ts', import.meta.url);
const HEADER =
  '// Generated from apps/api/openapi.production.json by openapi-typescript. Do not edit:\n' +
  '// run `pnpm openapi:update` after a route change (REQ-228).\n';
const STAMP = /^\/\/ Stamp: source ([0-9a-f]{64}), body ([0-9a-f]{64})\.\n\n/;
const OPTIONS = { alphabetize: true } as const;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/**
 * What decides the generated text: the document's bytes, the generator and Prettier versions,
 * their options and the header. Any change to one of them changes the stamp (D-1900).
 */
async function sourceStamp(): Promise<string> {
  const manifest = createRequire(import.meta.url).resolve('openapi-typescript/package.json');
  const generator: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
  const version: unknown =
    typeof generator === 'object' && generator !== null
      ? Reflect.get(generator, 'version')
      : undefined;
  const options = await resolveConfig(fileURLToPath(OUT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for the generated client');
  const recipe = JSON.stringify({
    generator: version,
    prettier: prettierVersion,
    options: OPTIONS,
    format: options,
    header: HEADER,
  });
  return sha256(Buffer.concat([Buffer.from(recipe), readFileSync(DOC)]));
}

async function generated(): Promise<string> {
  const ast = await openapiTS(DOC, OPTIONS);
  const options = await resolveConfig(fileURLToPath(OUT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for the generated client');
  const body = await format(astToString(ast), { ...options, parser: 'typescript' });
  return `${HEADER}// Stamp: source ${await sourceStamp()}, body ${sha256(body)}.\n\n${body}`;
}

describe('generated client types', () => {
  // Regenerating the 16 MB production document takes 7 to 12 s alone and passed 30 s under a
  // busy CI runner. Only `pnpm openapi:update` regenerates; the check reads the stamp the update
  // wrote, which names the exact inputs, so it costs one hash of the document (D-1900).
  it.runIf(process.env['UPDATE_OPENAPI'] === '1')(
    'REQ-228: pnpm openapi:update writes src/generated/api.ts from the production OpenAPI document',
    { timeout: 120_000 },
    async () => {
      expect(process.env['CI'], 'UPDATE_OPENAPI is for a local run only').toBeUndefined();
      writeFileSync(OUT, await generated());
    },
  );

  it('REQ-228: src/generated/api.ts matches the committed production OpenAPI document', async () => {
    expect(existsSync(OUT), 'run pnpm openapi:update').toBe(true);
    const text = readFileSync(OUT, 'utf8');
    expect(text.startsWith(HEADER), 'the header changed: run pnpm openapi:update').toBe(true);
    const stamp = STAMP.exec(text.slice(HEADER.length));
    expect(stamp, 'no stamp: run pnpm openapi:update').not.toBeNull();
    const body = text.slice(HEADER.length + (stamp?.[0].length ?? 0));
    expect(stamp?.[1], 'the document changed: run pnpm openapi:update and commit it').toBe(
      await sourceStamp(),
    );
    expect(stamp?.[2], 'the generated file was edited by hand: run pnpm openapi:update').toBe(
      sha256(body),
    );
  });

  it('REQ-436: the production OpenAPI document and SDK expose the sign-in settings keys', () => {
    const keys = [
      'session_idle_minutes',
      'session_absolute_hours',
      'require_totp_for_admins',
    ] as const;
    type Setting = paths['/settings/runtime/{key}'];
    type Listed =
      paths['/settings/runtime']['get']['responses'][200]['content']['application/json'][number];
    expectTypeOf<(typeof keys)[number]>().toExtend<Setting['get']['parameters']['path']['key']>();
    expectTypeOf<(typeof keys)[number]>().toExtend<Setting['put']['parameters']['path']['key']>();
    expectTypeOf<(typeof keys)[number]>().toExtend<Listed['key']>();
    const document = readFileSync(DOC, 'utf8');
    const sdk = readFileSync(OUT, 'utf8');
    for (const key of keys) {
      expect(document.includes(`"${key}"`), `${key} in production OpenAPI`).toBe(true);
      expect(sdk.includes(`'${key}'`), `${key} in generated SDK types`).toBe(true);
    }
  });
});

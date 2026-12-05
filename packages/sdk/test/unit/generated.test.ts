import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import openapiTS, { astToString } from 'openapi-typescript';
import { format, resolveConfig } from 'prettier';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { paths } from '../../src/generated/api.js';

const DOC = new URL('../../../../apps/api/openapi.production.json', import.meta.url);
const OUT = new URL('../../src/generated/api.ts', import.meta.url);
const HEADER =
  '// Generated from apps/api/openapi.production.json by openapi-typescript. Do not edit:\n' +
  '// run `pnpm openapi:update` after a route change (REQ-228).\n\n';

async function generated(): Promise<string> {
  const ast = await openapiTS(DOC, { alphabetize: true });
  const options = await resolveConfig(fileURLToPath(OUT), { editorconfig: true });
  if (options === null) throw new Error('no Prettier config found for the generated client');
  return format(HEADER + astToString(ast), { ...options, parser: 'typescript' });
}

// Generating and formatting the whole production document takes about a second alone, but over
// the default 5 s on a CI runner busy with the rest of the suite, and it grows with every route.
const slow = { timeout: 30_000 };

describe('generated client types', () => {
  it(
    'REQ-228: src/generated/api.ts matches the committed production OpenAPI document',
    slow,
    async () => {
      const text = await generated();
      if (process.env['UPDATE_OPENAPI'] === '1') {
        expect(process.env['CI'], 'UPDATE_OPENAPI is for a local run only').toBeUndefined();
        writeFileSync(OUT, text);
      }
      expect(existsSync(OUT), 'run pnpm openapi:update').toBe(true);
      expect(text, 'the document changed: run pnpm openapi:update and commit it').toBe(
        readFileSync(OUT, 'utf8'),
      );
    },
  );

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

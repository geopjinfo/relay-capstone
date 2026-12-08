import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { DOC, HEADER, OUT, STAMP, sha256, sourceStamp } from '../../scripts/generate-api.js';
import type { paths } from '../../src/generated/api.js';

// Regenerating the 16 MB production document takes 7 to 12 s alone and passed 30 s under a busy
// CI runner, so `pnpm openapi:update` (scripts/generate-api.ts) regenerates and stamps the file
// and this check reads the stamp, which names the exact inputs (D-1900).
describe('generated client types', () => {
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

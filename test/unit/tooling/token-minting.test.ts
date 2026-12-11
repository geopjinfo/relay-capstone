import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

// Files that may mint inline. Anything else goes through newToken, newWebhookSecret or
// pkceChallenge from @relay/clients (D-2624). Empty: the helper lives in packages/clients.
const ALLOWED: readonly string[] = [];

// Any quoting and any whitespace or line breaks between the calls. PKCE hashes an ascii
// verifier, which tells it apart from the other sha256 digests (cache keys, issuers).
const Q = `['"\`]`;
const INLINE_TOKEN = new RegExp(
  `randomBytes\\s*\\([^)]*\\)\\s*\\.\\s*toString\\s*\\(\\s*${Q}base64url${Q}\\s*\\)`,
);
const INLINE_PKCE = new RegExp(
  `createHash\\s*\\(\\s*${Q}sha256${Q}\\s*\\)\\s*\\.\\s*update\\s*\\([^)]*,\\s*${Q}ascii${Q}\\s*\\)\\s*\\.\\s*digest\\s*\\(\\s*${Q}base64url${Q}\\s*\\)`,
);

function sources(dir: string): string[] {
  return readdirSync(repo + '/' + dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => e.parentPath.slice(repo.length) + '/' + e.name);
}

describe('token minting', () => {
  it('REQ-790: the patterns catch other quoting and line breaks', () => {
    const minted = [
      'randomBytes(32).toString("base64url")',
      'randomBytes(n)\n    .toString(`base64url`)',
    ];
    for (const text of minted) expect(INLINE_TOKEN.test(text)).toBe(true);
    const pkce = 'createHash("sha256")\n  .update(verifier, "ascii")\n  .digest("base64url")';
    expect(INLINE_PKCE.test(pkce)).toBe(true);
    expect(INLINE_TOKEN.test("randomBytes(32).toString('base64')")).toBe(false);
  });

  it('REQ-790: api and worker mint tokens, secrets and PKCE challenges only through the helpers', () => {
    const offenders = [...sources('apps/api/src'), ...sources('apps/worker/src')]
      .filter((f) => !ALLOWED.includes(f))
      .filter((f) => {
        const text = readFileSync(repo + '/' + f, 'utf8');
        return INLINE_TOKEN.test(text) || INLINE_PKCE.test(text);
      });
    expect(offenders).toEqual([]);
  });
});

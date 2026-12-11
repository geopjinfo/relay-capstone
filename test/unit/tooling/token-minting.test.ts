import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

// Files that may mint inline. Anything else goes through newToken, newWebhookSecret or
// pkceChallenge from @relay/clients (D-2624). Empty: the helper lives in packages/clients.
const ALLOWED: readonly string[] = [];

const INLINE_TOKEN = /randomBytes\([^)]*\)\.toString\('base64url'\)/;
const INLINE_PKCE = /createHash\('sha256'\)\.update\([^)]*,\s*'ascii'\)\.digest\('base64url'\)/;

function sources(dir: string): string[] {
  return readdirSync(repo + '/' + dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => e.parentPath.slice(repo.length) + '/' + e.name);
}

describe('token minting', () => {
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

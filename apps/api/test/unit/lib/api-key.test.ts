import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  API_KEY_PREFIX_LENGTH,
  apiKeyEnvFor,
  looksLikeApiKey,
  mintApiKey,
  parseApiKey,
} from '../../../src/lib/api-key.js';

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

describe('api key format', () => {
  it('REQ-212: a minted key is rly_<env>_ plus 36 base62 characters, and parses back to its hash', () => {
    for (const env of ['live', 'test'] as const) {
      const k = mintApiKey(env);
      expect(k.key).toMatch(new RegExp(`^rly_${env}_[0-9A-Za-z]{36}$`));
      expect(k.prefix).toBe(k.key.slice(0, API_KEY_PREFIX_LENGTH));
      expect(k.prefix).toHaveLength(17);
      expect(k.secretSha256.equals(sha(k.key))).toBe(true);
      expect(parseApiKey(k.key, env)?.equals(k.secretSha256)).toBe(true);
      expect(looksLikeApiKey(k.key)).toBe(true);
    }
  });

  it('REQ-212: keys are unique and their characters are spread over the whole alphabet', () => {
    const keys = Array.from({ length: 500 }, () => mintApiKey('test').key);
    expect(new Set(keys).size).toBe(500);
    const chars = new Set(
      keys.flatMap((k) => Array.from({ length: 30 }, (_, i) => k.charAt(9 + i))),
    );
    expect(chars.size).toBe(62);
  });

  it('REQ-212: a changed character, the other environment or a wrong shape fails the checksum or the parse', () => {
    const { key } = mintApiKey('test');
    const i = 20;
    const swapped = `${key.slice(0, i)}${key[i] === 'a' ? 'b' : 'a'}${key.slice(i + 1)}`;
    expect(parseApiKey(swapped, 'test')).toBeNull();
    expect(parseApiKey(key, 'live')).toBeNull();
    expect(parseApiKey(key.replace('rly_test_', 'rly_live_'), 'live')).toBeNull();
    for (const bad of ['', 'rly_', `${key}x`, key.slice(0, -1), `rly_prod_${key.slice(9)}`]) {
      expect(parseApiKey(bad, 'test'), bad).toBeNull();
    }
    expect(looksLikeApiKey('t'.repeat(43))).toBe(false);
  });

  it('REQ-212: live keys only under NODE_ENV=production', () => {
    expect(apiKeyEnvFor('production')).toBe('live');
    expect(apiKeyEnvFor('test')).toBe('test');
    expect(apiKeyEnvFor('development')).toBe('test');
  });
});

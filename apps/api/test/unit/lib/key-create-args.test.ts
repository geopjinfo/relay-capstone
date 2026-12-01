import { describe, expect, it } from 'vitest';
import { parseKeyCreateArgs } from '../../../src/lib/key-create-args.js';

describe('key-create arguments', () => {
  it('REQ-276: the operator key tool takes a name, scopes as a list or repeated, and an optional expiry', () => {
    expect(
      parseKeyCreateArgs({ name: ' deploy ', scope: ['runs:read,runs:write', 'runs:read'] }),
    ).toEqual({
      ok: true,
      args: { name: 'deploy', scopes: ['runs:read', 'runs:write'], expiresInDays: null },
    });
    expect(
      parseKeyCreateArgs({ name: 'ci', scope: ['workflows:read'], 'expires-in-days': '90' }),
    ).toEqual({ ok: true, args: { name: 'ci', scopes: ['workflows:read'], expiresInDays: 90 } });
    const refused = [
      {},
      { name: '', scope: ['runs:read'] },
      { name: 'x'.repeat(101), scope: ['runs:read'] },
      { name: 'ci' },
      { name: 'ci', scope: ['runs:read', 'keys:write'] },
      { name: 'ci', scope: ['runs:read'], 'expires-in-days': '0' },
      { name: 'ci', scope: ['runs:read'], 'expires-in-days': '3651' },
      { name: 'ci', scope: ['runs:read'], 'expires-in-days': '1.5' },
    ];
    for (const values of refused) {
      expect(parseKeyCreateArgs(values).ok, JSON.stringify(values)).toBe(false);
    }
    // An unknown scope is named by the rule, not echoed back.
    const bad = parseKeyCreateArgs({ name: 'ci', scope: ['<script>'] });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain('<script>');
  });
});

import { describe, expect, it } from 'vitest';
import type { ApiKeyRecord, ApiKeyRepository, NewApiKey, UnitOfWork } from '@relay/db';
import {
  MIN_LIFETIME_MS,
  createApiKeyService,
  type ApiKeyRepositories,
} from '../../../src/services/api-key-service.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');

function fakeRepo(): ApiKeyRepository & { created: NewApiKey[] } {
  const rows = new Map<string, ApiKeyRecord>();
  const created: NewApiKey[] = [];
  return {
    created,
    create: (k) => {
      created.push(k);
      const r: ApiKeyRecord = {
        id: k.id,
        workspaceId: 'ws_default',
        name: k.name,
        prefix: k.prefix,
        scopes: [...new Set(k.scopes)],
        createdByUserId: k.createdByUserId,
        createdAt: new Date(NOW),
        expiresAt: k.expiresAt,
        revokedAt: null,
        lastUsedAt: null,
      };
      rows.set(k.id, r);
      return Promise.resolve(r);
    },
    findUsable: () => Promise.resolve(null),
    list: () => Promise.resolve([...rows.values()]),
    get: (id) => Promise.resolve(rows.get(id) ?? null),
    revoke: (id) => {
      const r = rows.get(id);
      if (r === undefined) return Promise.resolve('not_found');
      if (r.revokedAt !== null) return Promise.resolve('already_revoked');
      rows.set(id, { ...r, revokedAt: new Date(NOW) });
      return Promise.resolve('revoked');
    },
    touch: () => Promise.resolve(false),
  };
}

function setup() {
  const repo = fakeRepo();
  const uow: UnitOfWork<ApiKeyRepositories> = { transaction: (fn) => fn({ apiKeys: repo }) };
  return { repo, service: createApiKeyService({ uow, env: 'live', now: () => NOW }) };
}

describe('api key service', () => {
  it('REQ-212: create mints a live key, stores only its hash and prefix, and returns the key once', async () => {
    const { repo, service } = setup();
    const res = await service.create({ name: 'ci', scopes: ['runs:write'], expiresAt: null });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.key).toMatch(/^rly_live_[0-9A-Za-z]{36}$/);
    expect(res.value.record.id).toMatch(/^key_[0-9a-f-]{36}$/);
    const stored = repo.created[0];
    expect(stored?.prefix).toBe(res.value.key.slice(0, 17));
    expect(JSON.stringify(stored)).not.toContain(res.value.key);
    expect(stored?.createdByUserId).toBeNull();
  });

  it('REQ-212: an expiry less than a minute ahead is a 400 naming body.expires_at, so skew cannot mint a dead key', async () => {
    const { repo, service } = setup();
    for (const at of [NOW, NOW + MIN_LIFETIME_MS - 1]) {
      const res = await service.create({
        name: 'ci',
        scopes: ['runs:read'],
        expiresAt: new Date(at),
      });
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'invalid_request', details: [{ path: 'body.expires_at' }] },
      });
    }
    expect(repo.created).toEqual([]);
    const okAt = new Date(NOW + MIN_LIFETIME_MS);
    expect((await service.create({ name: 'ci', scopes: ['runs:read'], expiresAt: okAt })).ok).toBe(
      true,
    );
  });

  it('REQ-212: revoke is idempotent, and an unknown id is not found', async () => {
    const { service } = setup();
    const made = await service.create({ name: 'ci', scopes: ['runs:read'], expiresAt: null });
    if (!made.ok) throw new Error('create failed');
    const id = made.value.record.id;
    const first = await service.revoke(id);
    const second = await service.revoke(id);
    expect(first.ok && first.value).toMatchObject({
      revoked: true,
      record: { revokedAt: new Date(NOW) },
    });
    expect(second.ok && second.value).toMatchObject({
      revoked: false,
      record: { revokedAt: new Date(NOW) },
    });
    expect(await service.revoke('key_nope')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await service.get('key_nope')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });
});

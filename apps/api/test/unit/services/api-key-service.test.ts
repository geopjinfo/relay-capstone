import { describe, expect, it } from 'vitest';
import type { ApiKeyRecord, ApiKeyRepository, NewApiKey, UnitOfWork } from '@relay/db';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';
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
        ...(k.tenant === undefined ? {} : { tenant: k.tenant }),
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
    tenantOf: (id) => Promise.resolve(rows.get(id)?.tenant ?? null),
  };
}

function setup(opts: { secretBindings?: boolean } = {}) {
  const repo = fakeRepo();
  const audit = fakeAudit();
  const uow: UnitOfWork<ApiKeyRepositories> = {
    transaction: (fn) => fn({ apiKeys: repo, audit }),
  };
  return {
    repo,
    audit,
    service: createApiKeyService({
      uow,
      env: 'live',
      now: () => NOW,
      ...(opts.secretBindings === true ? { secretBindings: true } : {}),
    }),
  };
}

describe('api key service', () => {
  it('REQ-212: create mints a live key, stores only its hash and prefix, and returns the key once', async () => {
    const { repo, service } = setup();
    const res = await service.create(
      { name: 'ci', scopes: ['runs:write'], expiresAt: null },
      TEST_SOURCE,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.key).toMatch(/^rly_live_[0-9A-Za-z]{36}$/);
    expect(res.value.record.id).toMatch(/^key_[0-9a-f-]{36}$/);
    const stored = repo.created[0];
    expect(stored?.prefix).toBe(res.value.key.slice(0, 17));
    expect(JSON.stringify(stored)).not.toContain(res.value.key);
    expect(stored?.createdByUserId).toBeNull();
  });

  it('REQ-215: create and revoke are audited with the name and scopes, never the key; a repeat revoke is not', async () => {
    const { audit, service } = setup();
    const person = {
      ...TEST_SOURCE,
      actorType: 'user',
      actorId: 'usr_1',
      channel: 'console',
    } as const;
    const made = await service.create(
      { name: 'ci', scopes: ['runs:read'], expiresAt: null },
      person,
    );
    if (!made.ok) throw new Error('create failed');
    const id = made.value.record.id;
    await service.revoke(id, person);
    await service.revoke(id, person);
    expect(audit.events).toEqual([
      expect.objectContaining({
        actorType: 'user',
        actorId: 'usr_1',
        channel: 'console',
        area: 'api_keys',
        action: 'created',
        targetType: 'api_key',
        targetId: id,
        outcome: 'success',
        summary: { after: { name: 'ci', scopes: ['runs:read'], expires_at: null } },
      }),
      expect.objectContaining({ action: 'revoked', targetId: id, summary: { name: 'ci' } }),
    ]);
    expect(JSON.stringify(audit.events)).not.toContain(made.value.key);
    expect(JSON.stringify(audit.events)).not.toContain(made.value.key.slice(0, 17));
  });

  it('REQ-215: a key a signed-in person creates records them as its creator', async () => {
    const { repo, service } = setup();
    await service.create(
      { name: 'ci', scopes: ['runs:read'], expiresAt: null },
      { ...TEST_SOURCE, actorType: 'user', actorId: 'usr_1', channel: 'console' },
    );
    expect(repo.created[0]?.createdByUserId).toBe('usr_1');
  });

  it('REQ-212: an expiry less than a minute ahead is a 400 naming body.expires_at, so skew cannot mint a dead key', async () => {
    const { repo, service } = setup();
    for (const at of [NOW, NOW + MIN_LIFETIME_MS - 1]) {
      const res = await service.create(
        {
          name: 'ci',
          scopes: ['runs:read'],
          expiresAt: new Date(at),
        },
        TEST_SOURCE,
      );
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'invalid_request', details: [{ path: 'body.expires_at' }] },
      });
    }
    expect(repo.created).toEqual([]);
    const okAt = new Date(NOW + MIN_LIFETIME_MS);
    expect(
      (await service.create({ name: 'ci', scopes: ['runs:read'], expiresAt: okAt }, TEST_SOURCE))
        .ok,
    ).toBe(true);
  });

  it('REQ-212: revoke is idempotent, and an unknown id is not found', async () => {
    const { service } = setup();
    const made = await service.create(
      { name: 'ci', scopes: ['runs:read'], expiresAt: null },
      TEST_SOURCE,
    );
    if (!made.ok) throw new Error('create failed');
    const id = made.value.record.id;
    const first = await service.revoke(id, TEST_SOURCE);
    const second = await service.revoke(id, TEST_SOURCE);
    expect(first.ok && first.value).toMatchObject({
      revoked: true,
      record: { revokedAt: new Date(NOW) },
    });
    expect(second.ok && second.value).toMatchObject({
      revoked: false,
      record: { revokedAt: new Date(NOW) },
    });
    expect(await service.revoke('key_nope', TEST_SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await service.get('key_nope')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });
  it('REQ-384: a key carries a tenant only with RELAY_SECRET_BINDINGS on, and the audit names it', async () => {
    const off = setup();
    const refused = await off.service.create(
      { name: 'acme', scopes: ['runs:write'], expiresAt: null, tenant: 'acme' },
      TEST_SOURCE,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(off.repo.created).toHaveLength(0);

    const on = setup({ secretBindings: true });
    const res = await on.service.create(
      { name: 'acme', scopes: ['runs:write'], expiresAt: null, tenant: 'acme' },
      TEST_SOURCE,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(on.repo.created[0]?.tenant).toBe('acme');
    expect(res.value.record.tenant).toBe('acme');
    expect(on.audit.events[0]?.summary).toMatchObject({ after: { tenant: 'acme' } });
  });

  it('REQ-384: a key without a tenant stores and shows none', async () => {
    const { repo, service } = setup({ secretBindings: true });
    const res = await service.create(
      { name: 'ci', scopes: ['runs:write'], expiresAt: null },
      TEST_SOURCE,
    );
    expect(res.ok && res.value.record).not.toHaveProperty('tenant');
    expect(repo.created[0]).not.toHaveProperty('tenant');
  });
});

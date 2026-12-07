import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type {
  ConnectionRepository,
  KeyError,
  NewConnection,
  NewKey,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import type { UpstreamCall, UpstreamResult } from '../../src/services/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';

const workspace = randomUUID();
const origin = {
  provider: 'example',
  baseUrl: 'https://models.example.com/v1',
  prices: { chat: { inputPerMillion: 100, outputPerMillion: 200 } },
};
const call: UpstreamCall = {
  target: { provider: 'p', model: 'chat', price: { inputPerMillion: 1n, outputPerMillion: 1n } },
  body: { messages: [] },
  timeoutMs: 1_000,
};
const answer: UpstreamResult = { kind: 'ok', body: {}, usage: { prompt: 1, completion: 1 } };
const refused = (status: number): UpstreamResult => ({
  kind: 'failed',
  failure: 'rejected',
  status,
  message: 'refused',
});

/**
 * A repository that keeps one connection's keys the way the SQL does: the newest active key is
 * current, and an older active one is the previous key.
 */
function memoryRepo() {
  let connection: NewConnection | undefined;
  const keys: (NewKey & { revoked: boolean })[] = [];
  const errors = new Map<string, KeyError | null>();
  const active = () => keys.filter((k) => !k.revoked);
  const repo: ConnectionRepository = {
    insert(row) {
      connection = row;
      const { secretRef, kekId, wrappedKey, ciphertext, keyLastFour, keyFingerprint } = row;
      keys.push({
        secretRef,
        kekId,
        wrappedKey,
        ciphertext,
        keyLastFour,
        keyFingerprint,
        revoked: false,
      });
      return Promise.resolve(true);
    },
    list: () => Promise.resolve([]),
    find(_ws, id) {
      if (connection?.id !== id) return Promise.resolve(undefined);
      const current = keys.find((k) => k.secretRef === connection?.secretRef);
      if (current === undefined) return Promise.resolve(undefined);
      const prev = active().find((k) => k.secretRef !== current.secretRef);
      const { revoked, ...sealed } = current;
      const found: StoredConnection = {
        ...connection,
        ...sealed,
        currentRevoked: revoked,
        previous:
          prev === undefined
            ? null
            : {
                secretRef: prev.secretRef,
                kekId: prev.kekId,
                wrappedKey: prev.wrappedKey,
                ciphertext: prev.ciphertext,
              },
      };
      return Promise.resolve(found);
    },
    setEnabled(_ws, _id, enabled) {
      if (connection === undefined) return Promise.resolve(undefined);
      connection = { ...connection, enabled };
      return Promise.resolve(undefined);
    },
    rotate(_ws, id, key) {
      if (connection?.id !== id) return Promise.resolve('not_found');
      if (active().length >= 2) return Promise.resolve('rotation_in_progress');
      keys.push({ ...key, revoked: false });
      connection = { ...connection, ...key };
      return Promise.resolve('ok');
    },
    revoke(_ws, id, keyId) {
      const key = keys.find((k) => k.secretRef === keyId);
      if (connection?.id !== id || key === undefined) return Promise.resolve('not_found');
      key.revoked = true;
      const next = active().at(-1);
      if (keyId === connection.secretRef && next !== undefined) {
        connection = { ...connection, ...next };
      }
      return Promise.resolve('ok');
    },
    keys: () => Promise.resolve([]),
    recordKeyError(_ws, keyId, error) {
      errors.set(keyId, error);
      return Promise.resolve();
    },
  };
  return { repo, keys, errors, connection: () => connection };
}

function service(clock = { t: 0 }) {
  const memory = memoryRepo();
  const complete =
    vi.fn<(baseUrl: string, apiKey: string, req?: UpstreamCall) => Promise<UpstreamResult>>();
  const probe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const warnings: string[] = [];
  const connections = createProviderConnections({
    repo: memory.repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 7)),
    allowlist: [origin],
    probe,
    complete,
    newId: randomUUID,
    log: { warn: (_f, msg) => warnings.push(msg) },
    now: () => clock.t,
  });
  return { ...memory, complete, probe, connections, clock, warnings };
}

async function enabledConnection(s: ReturnType<typeof service>, apiKey: string) {
  const created = await s.connections.register(workspace, {
    provider: origin.provider,
    baseUrl: origin.baseUrl,
    models: ['chat'],
    apiKey,
  });
  const id = created?.id ?? '';
  await s.connections.setEnabled(workspace, id, true);
  return id;
}

const keyOf = (s: ReturnType<typeof service>, apiKey: string) =>
  s.keys.find((k) => k.keyLastFour === apiKey.slice(-4))?.secretRef ?? '';

describe('provider key rotation (REQ-412)', () => {
  it('REQ-412: a rotated key becomes current at once and the selector and connection id stay the same', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    const before = await s.connections.resolve(workspace, `${id}/chat`);
    s.complete.mockResolvedValue(answer);
    expect(await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' })).toMatchObject({
      connectionId: id,
    });
    const after = await s.connections.resolve(workspace, `${id}/chat`);
    expect(after?.target).toEqual(before?.target);
    await after?.call(call);
    expect(s.complete).toHaveBeenCalledTimes(1);
    expect(s.complete.mock.calls[0]?.[1]).toBe('new-key-0002');
  });

  it('REQ-412: a third active key is refused until one is revoked', async () => {
    const s = service();
    const id = await enabledConnection(s, 'key-one-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'key-two-0002' });
    expect(await s.connections.rotate(workspace, id, { apiKey: 'key-three-03' })).toBe(
      'rotation_in_progress',
    );
    await s.connections.revoke(workspace, id, keyOf(s, 'key-one-0001'));
    expect(await s.connections.rotate(workspace, id, { apiKey: 'key-three-03' })).toMatchObject({
      connectionId: id,
    });
  });

  it('REQ-412: when the provider refuses the current key, the call is sent once more with the previous key and the refusal is recorded', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    s.complete.mockResolvedValueOnce(refused(401)).mockResolvedValueOnce(answer);
    const target = await s.connections.resolve(workspace, `${id}/chat`);
    expect(await target?.call(call)).toEqual(answer);
    expect(s.complete.mock.calls.map((c) => c[1])).toEqual(['new-key-0002', 'old-key-0001']);
    expect(s.errors.get(keyOf(s, 'new-key-0002'))).toBe('auth_failed');
    expect(s.errors.has(keyOf(s, 'old-key-0001'))).toBe(false);
  });

  it('REQ-412: only a refusal of the key falls back; a rate limit or server error does not, and a lone key is never retried', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    s.complete.mockResolvedValueOnce(refused(403));
    const lone = await s.connections.resolve(workspace, `${id}/chat`);
    expect(await lone?.call(call)).toEqual(refused(403));
    expect(s.complete).toHaveBeenCalledTimes(1);
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    s.complete.mockClear();
    for (const status of [429, 500]) s.complete.mockResolvedValueOnce(refused(status));
    const target = await s.connections.resolve(workspace, `${id}/chat`);
    expect(await target?.call(call)).toEqual(refused(429));
    expect(await target?.call(call)).toEqual(refused(500));
    expect(s.complete).toHaveBeenCalledTimes(2);
  });

  it('REQ-412: the fallback call gets only the time left in the attempt, and none when too little is left', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    const timeouts: number[] = [];
    s.complete.mockImplementation((_url, _key, req?: UpstreamCall) => {
      timeouts.push(req?.timeoutMs ?? -1);
      s.clock.t += 700;
      return Promise.resolve(timeouts.length % 2 === 1 ? refused(401) : answer);
    });
    const target = await s.connections.resolve(workspace, `${id}/chat`);
    expect(await target?.call({ ...call, timeoutMs: 5_000 })).toEqual(answer);
    expect(timeouts).toEqual([5_000, 4_300]);
    timeouts.length = 0;
    expect(await target?.call({ ...call, timeoutMs: 1_500 })).toEqual(refused(401));
    expect(timeouts).toEqual([1_500]);
  });

  it('REQ-412: a lost key-error write is logged and never stops the fallback', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    s.repo.recordKeyError = () =>
      Promise.reject(Object.assign(new Error('denied'), { code: '42501' }));
    s.complete.mockResolvedValueOnce(refused(401)).mockResolvedValueOnce(answer);
    const target = await s.connections.resolve(workspace, `${id}/chat`);
    expect(await target?.call(call)).toEqual(answer);
    expect(s.warnings).toEqual(['provider key error not recorded']);
  });

  it('REQ-412: revoking takes effect on the next call: the previous key stops serving, and revoking the only key stops the connection', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    await s.connections.revoke(workspace, id, keyOf(s, 'old-key-0001'));
    s.complete.mockResolvedValue(refused(401));
    const target = await s.connections.resolve(workspace, `${id}/chat`);
    await target?.call(call);
    expect(s.complete.mock.calls.map((c) => c[1])).toEqual(['new-key-0002']);
    await s.connections.revoke(workspace, id, keyOf(s, 'new-key-0002'));
    expect(await s.connections.resolve(workspace, `${id}/chat`)).toBeUndefined();
    expect(await s.connections.test(workspace, id)).toEqual({ ok: false });
    expect(s.probe).not.toHaveBeenCalled();
  });

  it('REQ-412: revoking the current key promotes the previous one', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    await s.connections.rotate(workspace, id, { apiKey: 'new-key-0002' });
    await s.connections.revoke(workspace, id, keyOf(s, 'new-key-0002'));
    s.complete.mockResolvedValue(answer);
    await (await s.connections.resolve(workspace, `${id}/chat`))?.call(call);
    expect(s.complete.mock.calls.map((c) => c[1])).toEqual(['old-key-0001']);
  });

  it('REQ-412: a failed test records probe_failed on the current key and a passing one clears it', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    const key = keyOf(s, 'old-key-0001');
    s.probe.mockResolvedValueOnce(false);
    expect(await s.connections.test(workspace, id)).toEqual({ ok: false });
    expect(s.errors.get(key)).toBe('probe_failed');
    expect(await s.connections.test(workspace, id)).toEqual({ ok: true });
    expect(s.errors.get(key)).toBeNull();
  });

  it('REQ-412: a replacement key is sealed like the first: never stored or returned in the clear', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    const apiKey = `sk-${randomUUID()}`;
    const out = await s.connections.rotate(workspace, id, { apiKey });
    expect(JSON.stringify(out)).not.toContain(apiKey);
    const stored = s.keys.at(-1);
    expect(stored?.ciphertext.includes(Buffer.from(apiKey))).toBe(false);
    expect(stored?.keyLastFour).toBe(apiKey.slice(-4));
  });

  it('REQ-412: the admin routes rotate, list and revoke keys under the admin token, answer 409 for a third key and 404 for an unknown one, and never echo a key', async () => {
    const s = service();
    const id = await enabledConnection(s, 'old-key-0001');
    const lines: string[] = [];
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({}, { write: (line) => lines.push(line) }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service: s.connections },
    });
    const url = `/admin/workspaces/${workspace}/connections/${id}/keys`;
    const headers = { authorization: `Bearer ${adminToken}` };
    const apiKey = `sk-${randomUUID()}`;
    try {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      const rotated = await app.inject({ method: 'POST', url, headers, payload: { apiKey } });
      expect(rotated.statusCode, rotated.body).toBe(200);
      expect(rotated.json()).toEqual({ connectionId: id, keys: [] });
      expect(rotated.body).not.toContain(apiKey);
      const third = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: { apiKey: `sk-${randomUUID()}` },
      });
      expect(third.statusCode).toBe(409);
      expect(third.json()).toMatchObject({ error: { code: 'rotation_in_progress' } });
      expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(200);
      const unknown = await app.inject({
        method: 'POST',
        url: `${url}/${randomUUID()}/revoke`,
        headers,
      });
      expect(unknown.statusCode).toBe(404);
      const revoked = await app.inject({
        method: 'POST',
        url: `${url}/${keyOf(s, 'old-key-0001')}/revoke`,
        headers,
      });
      expect(revoked.statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'POST', url: `${url}/not-a-uuid/revoke`, headers })).statusCode,
      ).toBe(400);
      const missing = await app.inject({
        method: 'POST',
        url: `/admin/workspaces/${workspace}/connections/${randomUUID()}/keys`,
        headers,
        payload: { apiKey },
      });
      expect(missing.statusCode).toBe(404);
      expect(lines.join('')).not.toContain(apiKey);
    } finally {
      await app.close();
    }
  });
});

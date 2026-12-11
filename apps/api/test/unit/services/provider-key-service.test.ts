import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRepository, NewAuditEvent, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { ConnectionAnswer, GatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';
import { createProviderKeyService } from '../../../src/services/provider-key-service.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const WS = 'ws_default';
const CONNECTION = randomUUID();
const [NEW_KEY, OLD_KEY] = [randomUUID(), randomUUID()];
const key = (id: string, state: 'current' | 'previous' | 'revoked', four: string) => ({
  id,
  state,
  keyLastFour: four,
  keyFingerprint: 'a'.repeat(64),
  createdAt: '2026-12-07T10:00:00.000000Z',
  revokedAt: state === 'revoked' ? '2026-12-07T11:00:00.000000Z' : null,
  lastError: null,
  lastErrorAt: null,
});
const ROTATED = {
  connectionId: CONNECTION,
  keys: [key(NEW_KEY, 'current', 'n3w4'), key(OLD_KEY, 'previous', '0ld1')],
};
const REVOKED = {
  connectionId: CONNECTION,
  keys: [key(NEW_KEY, 'current', 'n3w4'), key(OLD_KEY, 'revoked', '0ld1')],
};

function harness(answer: ConnectionAnswer, auditFails = false) {
  const rows: NewAuditEvent[] = [];
  const lines: string[] = [];
  const connection = vi.fn<GatewayAdmin['connection']>().mockResolvedValue(answer);
  const audit: AuditRepository = {
    append(e) {
      if (auditFails) return Promise.reject(new Error('audit insert refused'));
      rows.push(e);
      return Promise.resolve();
    },
  };
  const uow: UnitOfWork<{ audit: AuditRepository }> = { transaction: (fn) => fn({ audit }) };
  const logger = pino(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );
  const service = createProviderKeyService({ gateway: { connection }, uow, logger });
  return { service, connection, rows, lines };
}

describe('provider key service (REQ-412 part two)', () => {
  it('REQ-412: a rotation goes to the gateway for the session workspace and leaves one audit row naming the new key but not the key', async () => {
    const apiKey = `sk-${randomUUID()}`;
    const h = harness({ kind: 'ok', body: ROTATED });
    const res = await h.service.rotate(WS, CONNECTION, { apiKey }, SOURCE);
    expect(res).toEqual({ ok: true, value: ROTATED });
    expect(h.connection).toHaveBeenCalledWith(WS, {
      operation: 'rotate',
      id: CONNECTION,
      input: { apiKey },
    });
    expect(h.rows).toEqual([
      expect.objectContaining({
        area: 'platform',
        action: 'ai_connection_key_rotated',
        targetType: 'ai_connection',
        targetId: CONNECTION,
        summary: { key_id: NEW_KEY, key_last_four: 'n3w4' },
        outcome: 'success',
      }),
    ]);
    expect(JSON.stringify(h.rows)).not.toContain(apiKey);
    expect(h.lines.join('')).not.toContain(apiKey);
  });

  it('REQ-412: a revocation is audited with the key it revoked', async () => {
    const h = harness({ kind: 'ok', body: REVOKED });
    expect(await h.service.revoke(WS, CONNECTION, OLD_KEY, SOURCE)).toEqual({
      ok: true,
      value: REVOKED,
    });
    expect(h.connection).toHaveBeenCalledWith(WS, {
      operation: 'revoke',
      id: CONNECTION,
      keyId: OLD_KEY,
    });
    expect(h.rows).toEqual([
      expect.objectContaining({
        action: 'ai_connection_key_revoked',
        targetId: CONNECTION,
        summary: { key_id: OLD_KEY, key_last_four: '0ld1' },
      }),
    ]);
  });

  it('REQ-412: a third active key and a full connection are 409s, an unknown key 404, and none is audited', async () => {
    for (const [kind, code] of [
      ['rotation_in_progress', 'key_rotation_in_progress'],
      ['key_limit', 'key_limit_reached'],
    ] as const) {
      const h = harness({ kind });
      const res = await h.service.rotate(WS, CONNECTION, { apiKey: 'sk-0123456789' }, SOURCE);
      expect(res).toMatchObject({ ok: false, error: { code } });
      expect(h.rows).toEqual([]);
    }
    const missing = harness({ kind: 'not_found' });
    expect(await missing.service.revoke(WS, CONNECTION, OLD_KEY, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(missing.rows).toEqual([]);
  });

  it('REQ-412: a change whose audit row is lost is a logged 500, never a silent success', async () => {
    const h = harness({ kind: 'ok', body: REVOKED }, true);
    const res = await h.service.revoke(WS, CONNECTION, OLD_KEY, SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    expect(h.lines.join('')).toContain('ai connection key change unaudited');
    expect(h.lines.join('')).toContain(OLD_KEY);
  });

  it('REQ-412: an answer that is not a key list, or a gateway that is down, is a 500 that names nothing', async () => {
    for (const answer of [
      { kind: 'ok', body: { ...ROTATED, keys: [{ ...ROTATED.keys[0], apiKey: 'leak' }] } },
      { kind: 'unavailable', reason: 'upstream_timeout' },
    ] as const) {
      const h = harness(answer);
      const res = await h.service.keys(WS, CONNECTION);
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'internal_error', message: 'Internal error' },
      });
      expect(h.lines.join('')).toContain('provider key request unavailable');
      // REQ-411: the gateway's reason code, not a bare "unavailable" (#464).
      expect(h.lines.join('')).toContain(
        answer.kind === 'ok' ? '"reason":"unexpected_shape"' : '"reason":"upstream_timeout"',
      );
      expect(h.lines.join('')).not.toContain('leak');
    }
  });
  it('REQ-412: a rotation or revocation whose answer is lost is logged as an unknown outcome to reconcile', async () => {
    const rotate = harness({ kind: 'unavailable', reason: 'upstream_network' });
    const r1 = await rotate.service.rotate(WS, CONNECTION, { apiKey: 'sk-secret-value' }, SOURCE);
    expect(r1).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    const revoke = harness({ kind: 'ok', body: { nope: true } });
    const r2 = await revoke.service.revoke(WS, CONNECTION, OLD_KEY, SOURCE);
    expect(r2).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    for (const h of [rotate, revoke]) {
      const out = h.lines.join('');
      expect(out).toContain('ai connection key change outcome unknown');
      expect(out).toContain(
        h === rotate ? '"reason":"upstream_network"' : '"reason":"unexpected_shape"',
      );
      expect(out).toContain(CONNECTION);
      expect(out).not.toContain('sk-secret-value');
      expect(h.rows).toHaveLength(0);
    }
  });
});

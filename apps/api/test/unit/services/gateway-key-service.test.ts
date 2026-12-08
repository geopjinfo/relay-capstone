import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRepository, NewAuditEvent, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { GatewayAdmin, GatewayKeyAnswer } from '../../../src/lib/gateway-admin-client.js';
import { createGatewayKeyService } from '../../../src/services/gateway-key-service.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const WS = 'ws_default';
const KEY_ID = `ext_${randomUUID()}`;
const INPUT = {
  label: 'Support bot',
  routes: ['openai-main/gpt-6-luna'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
};
const view = (revoked: boolean) => ({
  id: KEY_ID,
  label: 'Support bot',
  routes: ['openai-main/gpt-6-luna'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
  spent_this_month_micros: '0',
  created_at: '2026-12-08T10:00:00.000Z',
  revoked_at: revoked ? '2026-12-08T11:00:00.000Z' : null,
});

function harness(
  answer: GatewayKeyAnswer,
  auditFails = false,
  now = Date.parse('2026-12-08T11:00:00.500Z'),
) {
  const rows: NewAuditEvent[] = [];
  const lines: string[] = [];
  const workspaces: string[] = [];
  const gatewayKey = vi.fn<GatewayAdmin['gatewayKey']>().mockResolvedValue(answer);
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
  const service = createGatewayKeyService({
    gateway: { gatewayKey },
    uow: (ws) => {
      workspaces.push(ws);
      return uow;
    },
    logger,
    now: () => now,
  });
  return { service, gatewayKey, rows, lines, workspaces };
}

describe('gateway key service (REQ-423 part two)', () => {
  it('REQ-423: a mint goes to the gateway for the session workspace, answers the key once, and audits it without the key', async () => {
    const key = `prism_${randomBytes(32).toString('base64url')}`;
    const h = harness({ kind: 'ok', body: { ...view(false), key } });
    const res = await h.service.mint(WS, INPUT, SOURCE);
    expect(res).toEqual({ ok: true, value: { ...view(false), key } });
    expect(h.gatewayKey).toHaveBeenCalledWith(WS, { operation: 'mint', input: INPUT });
    expect(h.rows).toEqual([
      expect.objectContaining({
        area: 'platform',
        action: 'ai_gateway_key_minted',
        targetType: 'ai_gateway_key',
        targetId: KEY_ID,
        summary: {
          label: 'Support bot',
          routes: ['openai-main/gpt-6-luna'],
          rpm_limit: 60,
          monthly_budget_micros: '5000000',
        },
        outcome: 'success',
      }),
    ]);
    expect(h.workspaces).toEqual([WS]);
    expect(JSON.stringify(h.rows)).not.toContain(key);
    expect(h.lines.join('')).not.toContain(key);
  });

  it('REQ-423: a revocation is audited with the key it revoked', async () => {
    const h = harness({ kind: 'ok', body: view(true) });
    expect(await h.service.revoke(WS, KEY_ID, SOURCE)).toEqual({ ok: true, value: view(true) });
    expect(h.gatewayKey).toHaveBeenCalledWith(WS, { operation: 'revoke', keyId: KEY_ID });
    expect(h.rows).toEqual([
      expect.objectContaining({
        action: 'ai_gateway_key_revoked',
        targetId: KEY_ID,
        summary: { label: 'Support bot' },
      }),
    ]);
  });

  it('REQ-423: the list is checked against the contract and never audited', async () => {
    const h = harness({ kind: 'ok', body: { keys: [view(false)] } });
    expect(await h.service.list(WS)).toEqual({ ok: true, value: { keys: [view(false)] } });
    expect(h.rows).toEqual([]);
    const odd = harness({ kind: 'ok', body: { keys: [{ ...view(false), key_hash: 'x' }] } });
    expect(await odd.service.list(WS)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
  });

  it('REQ-423: refusals map to 400, 404 and 409, and none is audited', async () => {
    for (const [kind, code] of [
      ['unknown_route', 'invalid_request'],
      ['refused', 'invalid_request'],
      ['key_limit', 'key_limit_reached'],
    ] as const) {
      const h = harness({ kind });
      expect(await h.service.mint(WS, INPUT, SOURCE)).toMatchObject({ ok: false, error: { code } });
      expect(h.rows).toEqual([]);
    }
    const missing = harness({ kind: 'not_found' });
    expect(await missing.service.revoke(WS, KEY_ID, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(missing.rows).toEqual([]);
  });

  it('REQ-423: a mint answer that is not a key is refused, and a lost answer is logged as an unknown outcome', async () => {
    const odd = harness({ kind: 'ok', body: { ...view(false), key: 'not-a-key' } });
    expect(await odd.service.mint(WS, INPUT, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    expect(odd.rows).toEqual([]);
    const lost = harness({ kind: 'unavailable', reason: 'timeout' });
    expect(await lost.service.mint(WS, INPUT, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error', message: 'Internal error' },
    });
    expect(lost.lines.join('')).toContain('gateway key change outcome unknown');
  });

  it('REQ-423: a change the gateway made but the audit lost is a 500 with an operator line, and the key stays out of the log', async () => {
    const key = `prism_${randomBytes(32).toString('base64url')}`;
    const h = harness({ kind: 'ok', body: { ...view(false), key } }, true);
    expect(await h.service.mint(WS, INPUT, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    const log = h.lines.join('');
    expect(log).toContain('gateway key change unaudited');
    expect(log).toContain(KEY_ID);
    expect(log).not.toContain(key);
  });

  it('REQ-423: revoking a key that was already revoked earlier answers it again with no second audit row', async () => {
    // The gateway keeps the first revoke time; an hour later the answer is the same key, so
    // nothing changed and the audit log must not show a second revocation.
    const later = harness(
      { kind: 'ok', body: view(true) },
      false,
      Date.parse('2026-12-08T12:00:00Z'),
    );
    expect(await later.service.revoke(WS, KEY_ID, SOURCE)).toEqual({ ok: true, value: view(true) });
    expect(later.rows).toEqual([]);
  });

  it('REQ-423: a mint answer that fails the shape check logs the minted key id when it has one, never the key', async () => {
    const key = `prism_${randomBytes(32).toString('base64url')}`;
    const odd = harness({ kind: 'ok', body: { ...view(false), key, extra: true } });
    expect(await odd.service.mint(WS, INPUT, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    const log = odd.lines.join('');
    expect(log).toContain('gateway key change outcome unknown');
    expect(log).toContain(KEY_ID);
    expect(log).not.toContain(key);
  });
});

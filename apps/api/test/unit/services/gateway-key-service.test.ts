import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuditOnceRepository,
  AuditOnceTarget,
  AuditRepository,
  NewAuditEvent,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { GatewayAdmin, GatewayKeyAnswer } from '../../../src/adapters/gateway-admin-client.js';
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

// `before` is what the gateway lists before a revoke; it defaults to the one answer for every call.
// `kept` holds audit rows already in the workspace, which every revoke looks up first.
function harness(
  answer: GatewayKeyAnswer,
  auditFails = false,
  before?: GatewayKeyAnswer,
  kept: NewAuditEvent[] = [],
  lookupFails = false,
) {
  const rows: NewAuditEvent[] = [];
  const reads: AuditOnceTarget[] = [];
  const lines: string[] = [];
  const workspaces: string[] = [];
  const gatewayKey = vi
    .fn<GatewayAdmin['gatewayKey']>()
    .mockImplementation((_ws, request) =>
      Promise.resolve(request.operation === 'list' && before !== undefined ? before : answer),
    );
  const audit: AuditRepository = {
    append(e) {
      if (auditFails) return Promise.reject(new Error('audit insert refused'));
      rows.push(e);
      return Promise.resolve();
    },
  };
  const auditOnce: AuditOnceRepository = {
    lockKept(target) {
      if (lookupFails) return Promise.reject(new Error('audit lookup timed out'));
      reads.push(target);
      return Promise.resolve(
        [...kept, ...rows].some(
          (r) =>
            r.action === target.action &&
            r.targetType === target.targetType &&
            r.targetId === target.targetId,
        ),
      );
    },
  };
  const uow: UnitOfWork<{ audit: AuditRepository; auditOnce: AuditOnceRepository }> = {
    transaction: (fn) => fn({ audit, auditOnce }),
  };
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
  });
  return { service, gatewayKey, rows, reads, lines, workspaces };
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

  it('REQ-423: a retried revoke whose first revoke left no audit row records it now, once', async () => {
    const already = { kind: 'ok', body: { keys: [view(true)] } } as const;
    const retry = harness({ kind: 'ok', body: view(true) }, false, already);
    expect(await retry.service.revoke(WS, KEY_ID, SOURCE)).toEqual({ ok: true, value: view(true) });
    expect(retry.gatewayKey).toHaveBeenNthCalledWith(1, WS, { operation: 'list' });
    expect(retry.rows).toEqual([
      expect.objectContaining({
        action: 'ai_gateway_key_revoked',
        targetType: 'ai_gateway_key',
        targetId: KEY_ID,
        summary: {
          label: 'Support bot',
          revoked_at: '2026-12-08T11:00:00.000Z',
          recorded_on_retry: true,
        },
        actorId: 'usr_admin',
        outcome: 'success',
      }),
    ]);
    expect(retry.reads).toEqual([
      { action: 'ai_gateway_key_revoked', targetType: 'ai_gateway_key', targetId: KEY_ID },
    ]);
    expect(retry.workspaces).toEqual([WS]);
    expect(retry.lines.join('')).toContain('gateway key revoke recorded on retry');

    // A second retry finds that row and adds none.
    expect((await retry.service.revoke(WS, KEY_ID, SOURCE)).ok).toBe(true);
    expect(retry.rows).toHaveLength(1);
  });

  it('REQ-423: a retried revoke whose first revoke was audited adds no row, and says so', async () => {
    const first: NewAuditEvent = {
      ...SOURCE,
      area: 'platform',
      action: 'ai_gateway_key_revoked',
      targetType: 'ai_gateway_key',
      targetId: KEY_ID,
      summary: { label: 'Support bot' },
      outcome: 'success',
    };
    const again = harness(
      { kind: 'ok', body: view(true) },
      false,
      { kind: 'ok', body: { keys: [view(true)] } },
      [first],
    );
    expect(await again.service.revoke(WS, KEY_ID, SOURCE)).toEqual({ ok: true, value: view(true) });
    expect(again.rows).toEqual([]);
    expect(again.lines.join('')).toContain('gateway key already revoked and audited');
  });

  it('REQ-423: a retried revoke whose audit write fails is a 500 that names the key', async () => {
    const lost = harness({ kind: 'ok', body: view(true) }, true, {
      kind: 'ok',
      body: { keys: [view(true)] },
    });
    expect(await lost.service.revoke(WS, KEY_ID, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    const log = lost.lines.join('');
    expect(log).toContain('gateway key change unaudited');
    expect(log).toContain('"step":"write"');
    expect(log).toContain(KEY_ID);
  });

  it('REQ-423: a revoke whose audit lookup fails is a 500 that logs the lookup and its cause, not a lost write', async () => {
    for (const before of [view(false), view(true)]) {
      const h = harness(
        { kind: 'ok', body: view(true) },
        false,
        {
          kind: 'ok',
          body: { keys: [before] },
        },
        [],
        true,
      );
      expect(await h.service.revoke(WS, KEY_ID, SOURCE)).toMatchObject({
        ok: false,
        error: { code: 'internal_error' },
      });
      const log = h.lines.join('');
      expect(log).toContain('gateway key revoke audit lookup failed');
      expect(log).toContain('"step":"lookup"');
      expect(log).toContain('audit lookup timed out');
      expect(log).toContain(KEY_ID);
      expect(log).not.toContain('gateway key change unaudited');
      expect(h.rows).toEqual([]);
    }
  });

  it('REQ-423: a first revoke is audited even when the gateway clock runs 90 s behind the api', async () => {
    // The answer's revoked_at sits 90 s before the api's clock; only the state before the call
    // decides whether this revoke changed anything.
    const behind = harness(
      {
        kind: 'ok',
        body: { ...view(true), revoked_at: new Date(Date.now() - 90_000).toISOString() },
      },
      false,
      { kind: 'ok', body: { keys: [view(false)] } },
    );
    expect((await behind.service.revoke(WS, KEY_ID, SOURCE)).ok).toBe(true);
    expect(behind.rows).toEqual([expect.objectContaining({ action: 'ai_gateway_key_revoked' })]);
  });

  it('REQ-423: when the read before a revoke fails or misses the key, the revoke is still audited', async () => {
    for (const before of [
      { kind: 'unavailable', reason: 'timeout' },
      { kind: 'ok', body: { keys: [] } },
      { kind: 'ok', body: { nope: true } },
    ] as const) {
      const h = harness({ kind: 'ok', body: view(true) }, false, before);
      expect((await h.service.revoke(WS, KEY_ID, SOURCE)).ok).toBe(true);
      expect(h.rows).toHaveLength(1);
    }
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

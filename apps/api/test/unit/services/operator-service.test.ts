import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { OperatorGrantHistoryItem, OperatorOrg, OperatorRepository } from '@relay/db';
import { createOperatorService } from '../../../src/services/operator-service.js';

const log = pino({ level: 'silent' });
const ACTOR = { userId: 'usr_op', channel: 'console', requestId: 'r1' } as const;

const org = (id: string, over: Partial<OperatorOrg> = {}): OperatorOrg => ({
  orgId: id,
  name: id,
  createdAt: new Date(0),
  planKey: 'free',
  limits: { workflows: 10 },
  limitsOverride: null,
  suspendedAt: null,
  suspendedReason: null,
  workspaces: 1,
  members: 1,
  usage: { runs: 0, steps: 0, aiSpendMicros: 0 },
  ...over,
});

function repo(
  orgs: OperatorOrg[],
  outcome: 'set' | 'no_plan' | 'unknown_org' = 'set',
  history: readonly OperatorGrantHistoryItem[] = [],
) {
  const calls: { since: string[]; overrides: unknown[]; historyLimits: number[] } = {
    since: [],
    overrides: [],
    historyLimits: [],
  };
  const r: OperatorRepository = {
    list: (after, limit, since) => {
      calls.since.push(since);
      return Promise.resolve(
        orgs
          .filter((o) => after === null || o.orgId > after)
          .slice(0, limit)
          .map((o) => ({ ...o, supportActive: o.orgId === 'org_granted' })),
      );
    },
    grantHistory: (id, limit, after) => {
      calls.historyLimits.push(limit);
      if (!orgs.some((o) => o.orgId === id)) return Promise.resolve(null);
      // Pages after the cursor's grant, as the database places it; an unplaceable cursor is refused.
      const from = after === null ? 0 : history.findIndex((g) => g.id === after) + 1;
      if (after !== null && from === 0) return Promise.resolve('unknown_cursor' as const);
      return Promise.resolve(history.slice(from, from + limit));
    },
    get: (id) => {
      const o = orgs.find((x) => x.orgId === id);
      return Promise.resolve(o === undefined ? null : { ...o, activeGrant: null });
    },
    setLimitsOverride: (_id, override) => {
      calls.overrides.push(override);
      return Promise.resolve(outcome);
    },
    setSuspended: () => Promise.resolve('suspended'),
  };
  return { r, calls };
}

describe('operator service (REQ-780)', () => {
  it('REQ-780: pages orgs by id and counts usage from the start of the UTC month', async () => {
    const { r, calls } = repo([org('org_a'), org('org_b'), org('org_c')]);
    const svc = createOperatorService({
      repo: r,
      now: () => new Date('2026-12-10T23:59:00Z'),
    });
    const first = await svc.list(null, 2);
    expect(first.ok && first.value.orgs.map((o) => o.org.orgId)).toEqual(['org_a', 'org_b']);
    expect(first.ok && first.value.nextCursor).toBe('org_b');
    const last = await svc.list('org_b', 2);
    expect(last.ok && last.value.nextCursor).toBeNull();
    expect(calls.since).toEqual(['2026-12-01', '2026-12-01']);
  });

  it('REQ-780: a full page of 200 asks for 201 and keeps the cursor when the 201st exists', async () => {
    const many = Array.from({ length: 201 }, (_, i) => org(`org_${String(i).padStart(3, '0')}`));
    const asked: number[] = [];
    const { r } = repo(many);
    const svc = createOperatorService({
      repo: {
        ...r,
        list: (after, limit, since) => {
          asked.push(limit);
          return r.list(after, limit, since);
        },
      },
    });
    const page = await svc.list(null, 200);
    expect(asked).toEqual([201]);
    expect(page.ok && page.value.orgs).toHaveLength(200);
    expect(page.ok && page.value.nextCursor).toBe('org_199');
    const last = await svc.list('org_199', 200);
    expect(last.ok && last.value.orgs.map((o) => o.org.orgId)).toEqual(['org_200']);
    expect(last.ok && last.value.nextCursor).toBeNull();
  });

  it('REQ-780: effective limits are the plan with the override on top, and null for a malformed plan', async () => {
    const { r } = repo([
      org('org_a', { limitsOverride: { workflows: 50, members: null } }),
      org('org_bad', { limits: { workflows: -1 } }),
    ]);
    const svc = createOperatorService({ repo: r });
    const a = await svc.get('org_a');
    expect(a.ok && a.value.effectiveLimits).toMatchObject({ workflows: 50, members: null });
    const bad = await svc.get('org_bad');
    expect(bad.ok && bad.value.effectiveLimits).toBeNull();
    expect(bad.ok && bad.value.planLimits).toEqual({ workflows: -1 });
  });

  it('REQ-780: an override stores only the keys sent, an empty one clears, and a plan-less org is refused', async () => {
    const { r, calls } = repo([org('org_a')]);
    const svc = createOperatorService({ repo: r });
    await svc.setLimits('org_a', { workflows: 5, members: null }, ACTOR, log);
    await svc.setLimits('org_a', {}, ACTOR, log);
    expect(calls.overrides).toEqual([{ workflows: 5, members: null }, null]);
    const none = createOperatorService({ repo: repo([org('org_a')], 'no_plan').r });
    expect(await none.setLimits('org_a', { workflows: 1 }, ACTOR, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    const missing = createOperatorService({ repo: repo([], 'unknown_org').r });
    expect(await missing.setLimits('org_x', null, ACTOR, log)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it("REQ-780: request limits are overridden like the counted ones and win over the plan's in the effective limits", async () => {
    const { r, calls } = repo([
      org('org_a', {
        limits: { requests_per_window: 1200, api_key_requests_per_window: 300 },
        limitsOverride: { requests_per_window: 50, api_key_requests_per_window: null },
      }),
    ]);
    const svc = createOperatorService({ repo: r });
    await svc.setLimits('org_a', { requests_per_window: 50, workflows: 5 }, ACTOR, log);
    expect(calls.overrides).toEqual([{ requests_per_window: 50, workflows: 5 }]);
    const a = await svc.get('org_a');
    expect(a.ok && a.value.planLimits).toEqual({
      requests_per_window: 1200,
      api_key_requests_per_window: 300,
    });
    // Null hands the key back to the install's default, ahead of the plan's value.
    expect(a.ok && a.value.effectiveLimits).toMatchObject({
      requests_per_window: 50,
      api_key_requests_per_window: null,
    });
  });

  it("REQ-780: a request limit the plan's schema refuses is refused before anything is stored", async () => {
    const { r, calls } = repo([org('org_a')]);
    const svc = createOperatorService({ repo: r });
    for (const bad of [{ requests_per_window: 0 }, { api_key_requests_per_window: 1_000_001 }]) {
      expect(await svc.setLimits('org_a', bad, ACTOR, log)).toMatchObject({
        ok: false,
        error: { code: 'invalid_request' },
      });
    }
    expect(calls.overrides).toEqual([]);
  });
});

describe('operator support grant history (REQ-781)', () => {
  const NOW = new Date('2026-12-10T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  const grant = (
    id: string,
    over: Partial<OperatorGrantHistoryItem> = {},
  ): OperatorGrantHistoryItem => ({
    id,
    grantedBy: 'usr_owner',
    createdAt: at('2026-12-10T10:00:00Z'),
    expiresAt: at('2026-12-10T14:00:00Z'),
    revokedAt: null,
    state: 'active',
    ...over,
  });

  it('REQ-781: each grant keeps the state the database read, in the order read', async () => {
    const { r, calls } = repo([org('org_a')], 'set', [
      grant('sgr_active'),
      // The process clock says this one still runs; the database said expired, and that wins.
      grant('sgr_db_expired', { expiresAt: at('2026-12-10T12:00:01Z'), state: 'expired' }),
      grant('sgr_revoked', { revokedAt: at('2026-12-10T11:00:00Z'), state: 'revoked' }),
    ]);
    const svc = createOperatorService({ repo: r, now: () => NOW });
    const res = await svc.grantHistory('org_a', null, 20);
    expect(res.ok && res.value.grants.map((g) => [g.id, g.state])).toEqual([
      ['sgr_active', 'active'],
      ['sgr_db_expired', 'expired'],
      ['sgr_revoked', 'revoked'],
    ]);
    // One more than asked, so the page knows whether another follows.
    expect(calls.historyLimits).toEqual([21]);
  });

  it('REQ-781: an unknown org has no history: not found', async () => {
    const svc = createOperatorService({ repo: repo([org('org_a')]).r });
    expect(await svc.grantHistory('org_missing', null, 50)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    const empty = await svc.grantHistory('org_a', null, 50);
    expect(empty.ok && empty.value).toEqual({ grants: [], nextCursor: null });
  });

  it('REQ-781: the history pages in order with no gap or repeat, and the last page has no cursor', async () => {
    const all = ['sgr_5', 'sgr_4', 'sgr_3', 'sgr_2', 'sgr_1'].map((id) => grant(id));
    const svc = createOperatorService({ repo: repo([org('org_a')], 'set', all).r });
    const seen: string[] = [];
    const cursors: (string | null)[] = [];
    let cursor: string | null = null;
    do {
      const res = await svc.grantHistory('org_a', cursor, 2);
      if (!res.ok) throw new Error(res.error.message);
      seen.push(...res.value.grants.map((g) => g.id));
      cursor = res.value.nextCursor;
      cursors.push(cursor);
    } while (cursor !== null);
    expect(seen).toEqual(all.map((g) => g.id));
    expect(cursors).toEqual(['sgr_4', 'sgr_2', null]);
    // A full last page says so instead of sending the operator to an empty one.
    const exact = await svc.grantHistory('org_a', 'sgr_2', 1);
    expect(exact.ok && exact.value).toMatchObject({ nextCursor: null });
  });

  it('REQ-781: a cursor naming no grant of the org is a bad request; an unknown org stays not found', async () => {
    const svc = createOperatorService({ repo: repo([org('org_a')], 'set', [grant('sgr_1')]).r });
    expect(await svc.grantHistory('org_a', 'sgr_other', 50)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(await svc.grantHistory('org_missing', 'sgr_1', 50)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('REQ-781: each list row carries whether the org has a support grant active now', async () => {
    const svc = createOperatorService({ repo: repo([org('org_a'), org('org_granted')]).r });
    const page = await svc.list(null, 50);
    expect(page.ok && page.value.orgs.map((o) => [o.org.orgId, o.supportActive])).toEqual([
      ['org_a', false],
      ['org_granted', true],
    ]);
  });
});

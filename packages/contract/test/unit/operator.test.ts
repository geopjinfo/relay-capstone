import { describe, expect, it } from 'vitest';
import { PLAN_LIMIT_KEYS, planLimitsSchema, REQUEST_LIMIT_KEYS } from '@relay/engine';
import {
  OperatorActiveGrant,
  OperatorLimitsOverride,
  OperatorOrgDetail,
  OperatorOrgList,
  OperatorLimitsRequest,
  OperatorOverride,
  OperatorRequestLimitsOverride,
  OperatorSuspendRequest,
  SupportGrantHistory,
  SupportGrantHistoryPage,
  SupportGrantHistoryItem,
  SupportGrantHistoryQuery,
} from '../../src/index.js';

describe('operator contract (REQ-780)', () => {
  it('REQ-780: the limits override takes exactly the plan limit keys, each a count or null', () => {
    expect(Object.keys(OperatorLimitsOverride.shape).sort()).toEqual([...PLAN_LIMIT_KEYS].sort());
    expect(OperatorLimitsRequest.parse({ limits: { runs_per_month: 10, members: null } })).toEqual({
      limits: { runs_per_month: 10, members: null },
    });
    expect(OperatorLimitsRequest.parse({ limits: null })).toEqual({ limits: null });
    for (const bad of [{ runs: 1 }, { members: -1 }, { workflows: 1.5 }, { retention_days: 0 }]) {
      expect(OperatorLimitsRequest.safeParse({ limits: bad }).success).toBe(false);
    }
  });

  it("REQ-780: the override also takes the REQ-756 request limits, checked as the plan's schema checks them", () => {
    expect(Object.keys(OperatorRequestLimitsOverride.shape).sort()).toEqual(
      [...REQUEST_LIMIT_KEYS].sort(),
    );
    expect(Object.keys(OperatorOverride.shape).sort()).toEqual(
      [...PLAN_LIMIT_KEYS, ...REQUEST_LIMIT_KEYS].sort(),
    );
    for (const key of REQUEST_LIMIT_KEYS) {
      for (const value of [null, 0, 1, 1_000_000, 1_000_001, 1.5, -1, '5', true]) {
        expect(
          OperatorLimitsRequest.safeParse({ limits: { [key]: value } }).success,
          `${key}=${String(value)}`,
        ).toBe(planLimitsSchema.shape[key].safeParse(value).success);
      }
    }
    expect(
      OperatorLimitsRequest.parse({ limits: { requests_per_window: 300, workflows: 5 } }),
    ).toEqual({ limits: { requests_per_window: 300, workflows: 5 } });
  });

  it('REQ-780: a suspension needs a reason of 1 to 500 characters', () => {
    expect(OperatorSuspendRequest.parse({ reason: '  abuse  ' })).toEqual({ reason: 'abuse' });
    expect(OperatorSuspendRequest.safeParse({ reason: '  ' }).success).toBe(false);
    expect(OperatorSuspendRequest.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
  });

  it("REQ-781: the org detail's active grant is null or ids and times with the read-only scope, and nothing else", () => {
    expect(Object.keys(OperatorActiveGrant.shape).sort()).toEqual(
      ['created_at', 'expires_at', 'granted_by', 'id', 'scope'].sort(),
    );
    const grant = {
      id: 'sgr_1',
      granted_by: 'usr_owner',
      scope: 'org_read_only',
      created_at: '2026-12-10T10:00:00.000Z',
      expires_at: '2026-12-10T12:00:00.000Z',
    };
    expect(OperatorActiveGrant.parse(grant)).toEqual(grant);
    expect(OperatorActiveGrant.safeParse({ ...grant, scope: 'write' }).success).toBe(false);
    expect(OperatorActiveGrant.safeParse({ ...grant, token: 'x' }).success).toBe(false);
    expect(OperatorOrgDetail.shape.active_grant.safeParse(null).success).toBe(true);
  });

  it("REQ-781: a history item is the grant's ids, times and state, with the read-only scope, and nothing else", () => {
    expect(Object.keys(SupportGrantHistoryItem.shape).sort()).toEqual(
      ['created_at', 'expires_at', 'granted_by', 'id', 'revoked_at', 'scope', 'state'].sort(),
    );
    const item = {
      id: 'sgr_1',
      granted_by: 'usr_owner',
      scope: 'org_read_only',
      created_at: '2026-12-10T10:00:00.000Z',
      expires_at: '2026-12-10T12:00:00.000Z',
      revoked_at: '2026-12-10T11:00:00.000Z',
      state: 'revoked',
    };
    expect(SupportGrantHistory.parse({ grants: [item] })).toEqual({ grants: [item] });
    for (const state of ['active', 'expired', 'revoked']) {
      expect(SupportGrantHistoryItem.safeParse({ ...item, state }).success, state).toBe(true);
    }
    expect(SupportGrantHistoryItem.safeParse({ ...item, state: 'pending' }).success).toBe(false);
    expect(SupportGrantHistoryItem.safeParse({ ...item, token: 'x' }).success).toBe(false);
    expect(SupportGrantHistoryItem.safeParse({ ...item, revoked_by: 'usr_x' }).success).toBe(false);
    expect(SupportGrantHistoryItem.safeParse({ ...item, revoked_at: null }).success).toBe(true);
  });

  it('REQ-781: the history takes a limit from 1 to 100, 50 when left out', () => {
    expect(SupportGrantHistoryQuery.parse({})).toEqual({ limit: 50 });
    expect(SupportGrantHistoryQuery.parse({ limit: '100' })).toEqual({ limit: 100 });
    for (const limit of ['0', '101', '1.5', 'x']) {
      expect(SupportGrantHistoryQuery.safeParse({ limit }).success, limit).toBe(false);
    }
    expect(SupportGrantHistoryQuery.safeParse({ limit: '5', cursor: 'x' }).success).toBe(false);
  });

  it("REQ-781: the history pages by a grant-id cursor and answers the next page's cursor", () => {
    expect(SupportGrantHistoryQuery.parse({ cursor: 'sgr_a-1' })).toEqual({
      limit: 50,
      cursor: 'sgr_a-1',
    });
    for (const cursor of ['', 'org_a', 'sgr_', 'sgr_a b', `sgr_${'a'.repeat(65)}`]) {
      expect(SupportGrantHistoryQuery.safeParse({ cursor }).success, cursor).toBe(false);
    }
    for (const next_cursor of ['sgr_a', null]) {
      expect(SupportGrantHistoryPage.safeParse({ grants: [], next_cursor }).success).toBe(true);
    }
    expect(SupportGrantHistoryPage.safeParse({ grants: [] }).success).toBe(false);
  });

  it('REQ-781: each org list row says whether a support grant is active; the detail has the grant itself', () => {
    const row = OperatorOrgList.shape.orgs.element;
    expect(row.shape.support_active.safeParse(true).success).toBe(true);
    expect(row.shape.support_active.safeParse(undefined).success).toBe(false);
    expect('support_active' in OperatorOrgDetail.shape).toBe(false);
  });
});

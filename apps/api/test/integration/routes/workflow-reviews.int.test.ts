import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, WorkflowReview, WorkflowReviewList, type WorkspaceRole } from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-591, D-1703: ask for a review of a draft; with publish_requires_review on, publish needs it.

const JSON_TYPE = { 'content-type': 'application/json' };
const WF = 'wf_slow_fulfillment';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

type Headers = Record<string, string>;

/** A signed-in member with `role`, given a session row directly. */
async function member(
  h: ApiHarness,
  role: WorkspaceRole,
): Promise<{ id: string; headers: Headers }> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `review-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return {
    id: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

function harness(env: Record<string, string>) {
  const state: { h?: ApiHarness } = {};
  beforeAll(async () => {
    state.h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DRAFT_REVIEW: 'true',
        ...env,
      },
    });
    await state.h.seed();
  });
  afterAll(async () => {
    await state.h?.close();
  });
  return () => {
    if (state.h === undefined) throw new Error('harness not started');
    return state.h;
  };
}

/** Calls against one workflow, as one caller. */
function client(h: ApiHarness) {
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, who: Headers, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: body === undefined ? who : { ...who, ...JSON_TYPE },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  return {
    call,
    list: async () => {
      const res = await call('GET', `/workflows/${WF}/reviews`, AUTH);
      expect(res.statusCode, res.body).toBe(200);
      return WorkflowReviewList.parse(JSON.parse(res.body));
    },
    request: (who: Headers) => call('POST', `/workflows/${WF}/reviews`, who),
    decide: (id: string, verb: string, who: Headers, body: unknown = {}) =>
      call('POST', `/workflows/${WF}/reviews/${id}/${verb}`, who, body),
    publish: (who: Headers = AUTH) => call('POST', `/workflows/${WF}/publish`, who),
    /** Changes the stored draft, so its hash moves. */
    edit: async (timeout: number) => {
      const got = await call('GET', `/workflows/${WF}`, AUTH);
      const parsed: unknown = JSON.parse(got.body);
      if (typeof parsed !== 'object' || parsed === null || !('definition' in parsed))
        throw new Error('no definition');
      const def = parsed.definition;
      if (typeof def !== 'object' || def === null || !('limits' in def))
        throw new Error('no limits');
      const limits = def.limits;
      if (typeof limits !== 'object' || limits === null) throw new Error('no limits');
      const res = await call('PUT', `/workflows/${WF}`, AUTH, {
        ...def,
        limits: { ...limits, timeout_seconds: timeout },
      });
      expect(res.statusCode, res.body).toBe(200);
    },
  };
}
const parse = (body: string) => WorkflowReview.parse(JSON.parse(body));

describe('draft review with publish_requires_review on (production, RELAY_DRAFT_REVIEW)', () => {
  const api = harness({ RELAY_PUBLISH_REQUIRES_REVIEW: '1' });

  it('REQ-591: publish is refused until another member approves this exact draft', async () => {
    const h = api();
    const c = client(h);
    const author = await member(h, 'editor');
    const reviewer = await member(h, 'editor');
    await c.edit(601);
    const refused = await c.publish();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused.body).code).toBe('review_required');
    // The Git commit header is an unverified drift guard, so it doesn't skip the review either.
    const viaGit = await c.call('POST', `/workflows/${WF}/publish`, {
      ...AUTH,
      'relay-git-commit': 'a'.repeat(40),
    });
    expect(errorOf(viaGit.body).code).toBe('review_required');

    // A key or the demo token asking would let its owner approve their own draft.
    expect((await c.request(AUTH)).statusCode).toBe(403);
    const asked = await c.request(author.headers);
    expect(asked.statusCode, asked.body).toBe(201);
    const review = parse(asked.body);
    expect(review).toMatchObject({ status: 'requested', current: true, requested_by: author.id });
    // Asking again on the same draft is the same open review.
    const again = await c.request(author.headers);
    expect(again.statusCode).toBe(200);
    expect(parse(again.body).id).toBe(review.id);

    const self = await c.decide(review.id, 'approve', author.headers);
    expect(self.statusCode, self.body).toBe(403);
    // A key or the demo token is no person to review.
    expect((await c.decide(review.id, 'approve', AUTH)).statusCode).toBe(403);

    const ok = await c.decide(review.id, 'approve', reviewer.headers, { note: 'looks right' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(parse(ok.body)).toMatchObject({
      status: 'approved',
      decided_by: reviewer.id,
      note: 'looks right',
      current: true,
    });
    expect((await c.decide(review.id, 'approve', reviewer.headers)).statusCode).toBe(409);
    const published = await c.publish();
    expect(published.statusCode, published.body).toBe(200);

    // An edit after approval moves the hash: the old approval no longer covers the draft.
    await c.edit(602);
    expect(errorOf((await c.publish()).body).code).toBe('review_required');
    const list = await c.list();
    expect(list.requires_review).toBe(true);
    expect(list.reviews[0]).toMatchObject({ id: review.id, status: 'approved', current: false });

    const actions = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', WF)
      .where('action', 'like', 'review_%')
      .orderBy('id')
      .execute();
    expect(actions.map((a) => a.action)).toEqual(['review_requested', 'review_approved']);
  });

  it('REQ-591: approving a draft that changed after the request is refused as stale', async () => {
    const h = api();
    const c = client(h);
    const author = await member(h, 'editor');
    const reviewer = await member(h, 'admin');
    await c.edit(611);
    const review = parse((await c.request(author.headers)).body);
    await c.edit(612);
    const stale = await c.decide(review.id, 'approve', reviewer.headers);
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorOf(stale.body).code).toBe('review_stale');
    // Asking again on the new draft withdraws the old request and opens one for this draft.
    const fresh = await c.request(author.headers);
    expect(fresh.statusCode).toBe(201);
    const reviews = (await c.list()).reviews;
    expect(reviews.slice(0, 2).map((r) => [r.status, r.current])).toEqual([
      ['requested', true],
      ['withdrawn', false],
    ]);
    expect(reviews[1]?.note).toBe('superseded by a newer draft');
    const superseded = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', WF)
      .where('action', '=', 'review_withdrawn')
      .execute();
    expect(superseded.map((a) => a.summary)).toContainEqual({
      review_id: review.id,
      superseded_by: reviews[0]?.id,
    });
  });

  it('REQ-591: changes can be requested with a note, and only the requester withdraws', async () => {
    const h = api();
    const c = client(h);
    const author = await member(h, 'editor');
    const reviewer = await member(h, 'editor');
    await c.edit(621);
    const first = parse((await c.request(author.headers)).body);
    const sent = await c.decide(first.id, 'request-changes', reviewer.headers, {
      note: 'raise the timeout',
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(parse(sent.body)).toMatchObject({
      status: 'changes_requested',
      note: 'raise the timeout',
    });
    expect(errorOf((await c.publish()).body).code).toBe('review_required');

    const second = parse((await c.request(author.headers)).body);
    const notMine = await c.decide(second.id, 'withdraw', reviewer.headers);
    expect(notMine.statusCode).toBe(403);
    const mine = await c.decide(second.id, 'withdraw', author.headers);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(parse(mine.body).status).toBe('withdrawn');
    expect((await c.decide(second.id, 'withdraw', author.headers)).statusCode).toBe(409);
    const unknown = await c.decide('rev_missing', 'approve', reviewer.headers);
    expect(unknown.statusCode).toBe(404);
    const audits = await h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', WF)
      .where('action', 'in', ['review_changes_requested', 'review_withdrawn'])
      .orderBy('id')
      .execute();
    expect(audits.map((a) => [a.action, a.summary])).toEqual(
      expect.arrayContaining([
        ['review_changes_requested', expect.objectContaining({ review_id: first.id })],
        ['review_withdrawn', { review_id: second.id }],
      ]),
    );
  });

  it('REQ-591: a viewer may read reviews but not ask; an approver role may not decide', async () => {
    const h = api();
    const c = client(h);
    const viewer = await member(h, 'viewer');
    const approver = await member(h, 'approver');
    const author = await member(h, 'editor');
    expect((await c.call('GET', `/workflows/${WF}/reviews`, viewer.headers)).statusCode).toBe(200);
    expect((await c.request(viewer.headers)).statusCode).toBe(403);
    await c.edit(631);
    const review = parse((await c.request(author.headers)).body);
    expect((await c.decide(review.id, 'approve', approver.headers)).statusCode).toBe(403);
  });

  it('REQ-591: rollback is not held for review, so an incident fix never waits', async () => {
    const h = api();
    const c = client(h);
    await c.edit(651);
    expect(errorOf((await c.publish()).body).code).toBe('review_required');
    const back = await c.call('POST', `/workflows/${WF}/versions/1/rollback`, AUTH);
    expect(back.statusCode, back.body).toBe(200);
  });
});

describe('draft review with publish_requires_review off', () => {
  const api = harness({});

  it('REQ-591: publish is unchanged while the setting is off, and reviews still work', async () => {
    const h = api();
    const c = client(h);
    await c.edit(641);
    expect((await c.publish()).statusCode).toBe(200);
    const author = await member(h, 'editor');
    expect((await c.request(author.headers)).statusCode).toBe(201);
    expect((await c.list()).requires_review).toBe(false);

    // Turned on as a workspace setting, it applies to the next publish without a restart.
    const admin = await member(h, 'admin');
    const on = await c.call('PUT', '/settings/runtime/publish_requires_review', admin.headers, {
      version: 0,
      value: 1,
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((await c.list()).requires_review).toBe(true);
    await c.edit(642);
    expect(errorOf((await c.publish()).body).code).toBe('review_required');
  });
});

describe('publish_requires_review without RELAY_DRAFT_REVIEW', () => {
  it('REQ-591: the setting cannot be turned on while nobody could ask for a review', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    try {
      await h.seed();
      const admin = await member(h, 'admin');
      const res = await h.app.inject({
        method: 'PUT',
        url: '/settings/runtime/publish_requires_review',
        headers: { ...admin.headers, ...JSON_TYPE },
        payload: JSON.stringify({ version: 0, value: 1 }),
      });
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res.body).message).toContain('RELAY_DRAFT_REVIEW');
    } finally {
      await h.close();
    }
  });
});

describe('draft review (graded)', () => {
  it('REQ-591: the graded profile has no review routes', async () => {
    const h = await startApi();
    try {
      const res = await h.app.inject({
        method: 'GET',
        url: `/workflows/${WF}/reviews`,
        headers: AUTH,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});

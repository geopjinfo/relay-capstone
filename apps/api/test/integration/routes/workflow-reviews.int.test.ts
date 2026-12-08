import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  ReviewComment,
  ReviewCommentList,
  ValidateResponse,
  VersionList,
  Workflow,
  WorkflowDiff,
  WorkflowReview,
  WorkflowReviewList,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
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
    edit: async (timeout: number, who: Headers = AUTH) => {
      const got = await call('GET', `/workflows/${WF}`, AUTH);
      const parsed: unknown = JSON.parse(got.body);
      if (typeof parsed !== 'object' || parsed === null || !('definition' in parsed))
        throw new Error('no definition');
      const def = parsed.definition;
      if (typeof def !== 'object' || def === null || !('limits' in def))
        throw new Error('no limits');
      const limits = def.limits;
      if (typeof limits !== 'object' || limits === null) throw new Error('no limits');
      const res = await call('PUT', `/workflows/${WF}`, who, {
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

  it('REQ-381: a publish request shows the reviewer the draft against what serves and its publish checks, and self-approval is blocked', async () => {
    const h = api();
    const c = client(h);
    const author = await member(h, 'editor');
    const reviewer = await member(h, 'editor');
    await c.edit(661, author.headers);
    expect(errorOf((await c.publish(author.headers)).body).code).toBe('review_required');
    const review = parse((await c.request(author.headers)).body);

    // What the reviewer reads before deciding: the structural diff from the last published
    // version (an edit took the workflow out of service, D-024)...
    const listed = await c.call('GET', `/workflows/${WF}/versions?limit=1`, reviewer.headers);
    const serving = VersionList.parse(JSON.parse(listed.body)).versions[0]?.version;
    expect(serving).toBeDefined();
    const diff = await c.call(
      'GET',
      `/workflows/${WF}/diff?from=${String(serving)}&to=draft`,
      reviewer.headers,
    );
    expect(diff.statusCode, diff.body).toBe(200);
    expect(WorkflowDiff.parse(JSON.parse(diff.body)).changes).toContainEqual(
      expect.objectContaining({ kind: 'changed', path: ['limits', 'timeout_seconds'], after: 661 }),
    );
    // ...and publish's own checks on that draft, with nothing stored.
    const got = Workflow.parse(
      JSON.parse((await c.call('GET', `/workflows/${WF}`, reviewer.headers)).body),
    );
    const checked = await c.call('POST', '/workflows/validate', reviewer.headers, got.definition);
    expect(checked.statusCode, checked.body).toBe(200);
    expect(ValidateResponse.parse(JSON.parse(checked.body)).valid).toBe(true);

    expect((await c.decide(review.id, 'approve', author.headers)).statusCode).toBe(403);
    expect((await c.decide(review.id, 'approve', reviewer.headers)).statusCode).toBe(200);
    expect((await c.publish(author.headers)).statusCode).toBe(200);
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

describe('draft review part two: editors and comments (production, RELAY_DRAFT_REVIEW)', () => {
  const api = harness({ RELAY_PUBLISH_REQUIRES_REVIEW: '1' });

  it('REQ-591: whoever edited the draft since the last publish cannot approve it, signed in or with their own key', async () => {
    const h = api();
    const c = client(h);
    const editor = await member(h, 'editor');
    const asker = await member(h, 'editor');
    const reviewer = await member(h, 'admin');
    // The editor changes the draft and a colleague asks: the editor still wrote what is reviewed.
    await c.edit(621, editor.headers);
    const first = parse((await c.request(asker.headers)).body);
    const own = await c.decide(first.id, 'approve', editor.headers);
    expect(own.statusCode, own.body).toBe(403);
    expect(errorOf(own.body).message).toMatch(/edited this draft/);
    // Asking for changes on it is fine; only approving is held.
    expect((await c.decide(first.id, 'request-changes', editor.headers)).statusCode).toBe(200);

    // The same rule follows a key the editor created.
    const k = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: `key_${randomUUID()}`,
      name: 'editor key',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['workflows:read', 'workflows:write'],
      createdByUserId: reviewer.id,
      expiresAt: null,
    });
    await c.edit(622, { authorization: `Bearer ${k.key}` });
    const second = parse((await c.request(asker.headers)).body);
    const viaKey = await c.decide(second.id, 'approve', reviewer.headers);
    expect(viaKey.statusCode, viaKey.body).toBe(403);
    // Someone who didn't touch it approves, and publish goes through.
    const third = await member(h, 'editor');
    expect((await c.decide(second.id, 'approve', third.headers)).statusCode).toBe(200);
    expect((await c.publish()).statusCode).toBe(200);

    // Edits before that publish were reviewed then; the editor may approve the next draft.
    await c.edit(623);
    const next = parse((await c.request(asker.headers)).body);
    const later = await c.decide(next.id, 'approve', editor.headers);
    expect(later.statusCode, later.body).toBe(200);
  });

  it('REQ-591: creating the workflow and writing the builder draft a commit brings in count as edits; a rollback clears them', async () => {
    const h = api();
    const c = client(h);
    const creator = await member(h, 'editor');
    const drafter = await member(h, 'editor');
    const asker = await member(h, 'editor');
    const clean = await member(h, 'admin');
    const id = `wf_rev_${randomUUID().slice(0, 8)}`;
    const definition = (message: string) => ({
      id,
      name: 'Review editors',
      trigger: { type: 'manual' },
      entry: 'say',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
      ],
    });
    const ask = async () => {
      const res = await c.call('POST', `/workflows/${id}/reviews`, asker.headers);
      expect(res.statusCode, res.body).toBe(201);
      return parse(res.body).id;
    };
    const approve = (rev: string, who: Headers) =>
      c.call('POST', `/workflows/${id}/reviews/${rev}/approve`, who, {});

    const created = await c.call('POST', '/workflows', creator.headers, definition('one'));
    expect(created.statusCode, created.body).toBe(201);
    const first = await ask();
    expect((await approve(first, creator.headers)).statusCode).toBe(403);
    expect((await approve(first, clean.headers)).statusCode).toBe(200);
    expect((await c.call('POST', `/workflows/${id}/publish`, AUTH)).statusCode).toBe(200);

    // The drafter writes the builder draft; someone else (here the demo token) commits it.
    const saved = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${id}/builder/draft`,
      headers: { ...drafter.headers, ...JSON_TYPE, 'if-match': '0' },
      payload: JSON.stringify({
        definition: definition('two'),
        ui: { schema: 1, nodes: {}, notes: [], groups: [] },
      }),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const committed = await h.app.inject({
      method: 'POST',
      url: `/workflows/${id}/builder/draft/commit`,
      headers: { ...AUTH, ...JSON_TYPE, 'if-match': '1' },
      payload: '{}',
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const second = await ask();
    const viaDraft = await approve(second, drafter.headers);
    expect(viaDraft.statusCode, viaDraft.body).toBe(403);

    // Rolling back to version 1 republishes it; the drafter's change is no longer the draft.
    const back = await c.call('POST', `/workflows/${id}/versions/1/rollback`, AUTH);
    expect(back.statusCode, back.body).toBe(200);
    await c.call('PUT', `/workflows/${id}`, AUTH, definition('three'));
    const third = await ask();
    const after = await approve(third, drafter.headers);
    expect(after.statusCode, after.body).toBe(200);
  });

  it('REQ-591: members comment on a review, on the whole draft or one node, oldest first', async () => {
    const h = api();
    const c = client(h);
    const author = await member(h, 'editor');
    const reviewer = await member(h, 'editor');
    const viewer = await member(h, 'viewer');
    await c.edit(631);
    const review = parse((await c.request(author.headers)).body);
    const url = `/workflows/${WF}/reviews/${review.id}/comments`;
    const got = await c.call('GET', `/workflows/${WF}`, AUTH);
    const nodeId = Workflow.parse(JSON.parse(got.body)).definition.nodes[0]?.id ?? 'none';

    const onNode = await c.call('POST', url, reviewer.headers, {
      node_id: nodeId,
      body: 'Is this timeout right?',
    });
    expect(onNode.statusCode, onNode.body).toBe(201);
    expect(ReviewComment.parse(JSON.parse(onNode.body))).toMatchObject({
      review_id: review.id,
      node_id: nodeId,
      author: reviewer.id,
      body: 'Is this timeout right?',
    });
    const whole = await c.call('POST', url, author.headers, { body: '  Yes, per the SLA.  ' });
    expect(whole.statusCode, whole.body).toBe(201);

    const missing = await c.call('POST', url, reviewer.headers, { node_id: 'nope', body: 'x' });
    expect(missing.statusCode).toBe(400);
    expect(errorOf(missing.body).message).toMatch(/no node nope/);
    expect((await c.call('POST', url, reviewer.headers, { body: '   ' })).statusCode).toBe(400);
    // A key or the demo token is no person to comment; a viewer can't write.
    expect((await c.call('POST', url, AUTH, { body: 'x' })).statusCode).toBe(403);
    const k = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: `key_${randomUUID()}`,
      name: 'comment key',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['workflows:read', 'workflows:write'],
      createdByUserId: reviewer.id,
      expiresAt: null,
    });
    const byKey = await c.call('POST', url, { authorization: `Bearer ${k.key}` }, { body: 'x' });
    expect(byKey.statusCode, byKey.body).toBe(403);
    expect((await c.call('POST', url, viewer.headers, { body: 'x' })).statusCode).toBe(403);
    const other = await c.call(
      'POST',
      `/workflows/${WF}/reviews/rev_missing/comments`,
      reviewer.headers,
      {
        body: 'x',
      },
    );
    expect(other.statusCode).toBe(404);

    const list = await c.call('GET', url, viewer.headers);
    expect(list.statusCode, list.body).toBe(200);
    const { comments } = ReviewCommentList.parse(JSON.parse(list.body));
    expect(comments.map((x) => [x.node_id, x.body])).toEqual([
      [nodeId, 'Is this timeout right?'],
      [null, 'Yes, per the SLA.'],
    ]);
    const audited = await h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('action', '=', 'review_commented')
      .where('target_id', '=', WF)
      .execute();
    expect(audited).toHaveLength(2);
    expect(JSON.stringify(audited)).not.toContain('timeout right');

    // A review holds at most 500 comments.
    await h.db
      .insertInto('workflow_review_comments')
      .values(
        Array.from({ length: 498 }, (_, i) => ({
          id: `rvc_fill${String(i)}`,
          workspace_id: DEFAULT_WORKSPACE_ID,
          review_id: review.id,
          node_id: null,
          author: reviewer.id,
          body: 'more',
        })),
      )
      .execute();
    const full = await c.call('POST', url, reviewer.headers, { body: 'one too many' });
    expect(full.statusCode, full.body).toBe(400);
    expect(errorOf(full.body).message).toMatch(/500 comments/);
  });
});

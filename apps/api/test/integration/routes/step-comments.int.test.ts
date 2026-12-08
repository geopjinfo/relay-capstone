import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreatedApiKey,
  ErrorBody,
  StepThread,
  StepThreadList,
  type WorkspaceRole,
} from '@relay/contract';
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

const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_STEP_COMMENTS: 'true' };

let h: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [h, off, graded] = await Promise.all([
    startApi({ env: ENV }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([h.close(), off.close(), graded.close()]);
});

type Auth = Record<string, string>;

let seq = 0;
/** A signed-in member with `role`, given a session row directly (login is REQ-211's test). */
async function member(role: WorkspaceRole, name: string): Promise<{ email: string; auth: Auth }> {
  seq += 1;
  const email = `${name}${String(seq)}@example.com`;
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
    email,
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
  return { email, auth: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' } };
}

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Comments ${id}`,
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  };
}

async function workflow(id: string): Promise<void> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify(def(id)),
  });
  expect(res.statusCode).toBe(201);
}

const post = (url: string, body: unknown, auth: Auth = AUTH, api = h) =>
  api.app.inject({
    method: 'POST',
    url,
    headers: { ...auth, ...JSON_TYPE },
    payload: JSON.stringify(body),
  });

const comment = (id: string, body: unknown, auth: Auth = AUTH) =>
  post(`/workflows/${id}/comments`, body, auth);

const list = (id: string, auth: Auth = AUTH, query = '') =>
  h.app.inject({ method: 'GET', url: `/workflows/${id}/comments${query}`, headers: auth });

const thread = (body: string): StepThread => StepThread.parse(JSON.parse(body));
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

/** Resolves once `n` sessions wait on a row lock, or rejects after 5 s. */
async function waitForLockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const row = await h.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`,
    );
    if ((row.rows[0]?.n ?? 0) >= n) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`fewer than ${String(n)} requests waited on the held row`);
}

describe('review comments on steps (REQ-331)', () => {
  it('REQ-331: starts a thread on a step and lists it with its author, oldest first', async () => {
    await workflow('wf_cmt_start');
    const first = await comment('wf_cmt_start', {
      node_id: 'say',
      body: 'Is #x the right channel?',
    });
    expect(first.statusCode).toBe(201);
    const t = thread(first.body);
    expect(t).toMatchObject({
      node_id: 'say',
      body: 'Is #x the right channel?',
      author: 'Demo token',
      yours: true,
      mentions: [],
      mentions_you: false,
      resolved_at: null,
      resolved_by: null,
      replies: [],
    });
    expect(t.id).toMatch(/^cmt_[0-9a-f]{24}$/);
    await comment('wf_cmt_start', { node_id: 'say', body: 'Second thought' });
    const all = StepThreadList.parse(JSON.parse((await list('wf_cmt_start')).body));
    expect(all.threads.map((x) => x.body)).toEqual(['Is #x the right channel?', 'Second thought']);
    const bySay = StepThreadList.parse(
      JSON.parse((await list('wf_cmt_start', AUTH, '?node_id=say')).body),
    );
    expect(bySay.threads).toHaveLength(2);
    const byOther = StepThreadList.parse(
      JSON.parse((await list('wf_cmt_start', AUTH, '?node_id=other')).body),
    );
    expect(byOther.threads).toEqual([]);
  });

  it('REQ-331: replies nest one level under their thread and must name its step', async () => {
    await workflow('wf_cmt_reply');
    const root = thread((await comment('wf_cmt_reply', { node_id: 'say', body: 'Root' })).body);
    const replied = await comment('wf_cmt_reply', {
      node_id: 'say',
      body: 'Reply',
      thread_id: root.id,
    });
    expect(replied.statusCode).toBe(201);
    expect(thread(replied.body).replies.map((r) => r.body)).toEqual(['Reply']);
    const reply = thread(replied.body).replies[0];
    // A reply to a reply is not a thread.
    const deeper = await comment('wf_cmt_reply', {
      node_id: 'say',
      body: 'Deeper',
      thread_id: reply?.id,
    });
    expect(deeper.statusCode).toBe(404);
    const wrongStep = await comment('wf_cmt_reply', {
      node_id: 'other',
      body: 'Elsewhere',
      thread_id: root.id,
    });
    expect(wrongStep.statusCode).toBe(400);
    expect(errorOf(wrongStep.body).details?.[0]?.path).toBe('node_id');
    const missing = await comment('wf_cmt_reply', {
      node_id: 'say',
      body: 'Nobody',
      thread_id: `cmt_${'0'.repeat(24)}`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('REQ-331: a new thread needs a step the saved workflow has, and a body that is not blank', async () => {
    await workflow('wf_cmt_valid');
    const ghost = await comment('wf_cmt_valid', { node_id: 'nope', body: 'Hello' });
    expect(ghost.statusCode).toBe(400);
    expect(errorOf(ghost.body).details?.[0]?.path).toBe('node_id');
    expect((await comment('wf_cmt_valid', { node_id: 'say', body: '   ' })).statusCode).toBe(400);
    expect(
      (await comment('wf_cmt_valid', { node_id: 'say', body: 'x'.repeat(4_001) })).statusCode,
    ).toBe(400);
  });

  it('REQ-331: resolving and reopening a thread records who did it and is idempotent', async () => {
    await workflow('wf_cmt_resolve');
    const ana = await member('editor', 'ana');
    const root = thread((await comment('wf_cmt_resolve', { node_id: 'say', body: 'Fix me' })).body);
    const resolved = await post(
      `/workflows/wf_cmt_resolve/comments/${root.id}/resolve`,
      {},
      ana.auth,
    );
    expect(resolved.statusCode).toBe(200);
    const r = thread(resolved.body);
    expect(r.resolved_by).toBe(ana.email);
    expect(r.resolved_at).not.toBeNull();
    // Again: nothing changes, not even the time.
    const again = thread(
      (await post(`/workflows/wf_cmt_resolve/comments/${root.id}/resolve`, {})).body,
    );
    expect(again.resolved_at).toBe(r.resolved_at);
    expect(again.resolved_by).toBe(ana.email);
    // Resolved threads still list.
    expect(
      StepThreadList.parse(JSON.parse((await list('wf_cmt_resolve')).body)).threads,
    ).toHaveLength(1);
    const reopened = thread(
      (await post(`/workflows/wf_cmt_resolve/comments/${root.id}/reopen`, {})).body,
    );
    expect(reopened.resolved_at).toBeNull();
    expect(reopened.resolved_by).toBeNull();
    // Only a thread resolves, not a reply.
    const reply = thread(
      (await comment('wf_cmt_resolve', { node_id: 'say', body: 'r', thread_id: root.id })).body,
    ).replies[0];
    expect(
      (await post(`/workflows/wf_cmt_resolve/comments/${reply?.id ?? ''}/resolve`, {})).statusCode,
    ).toBe(404);
  });

  it('REQ-331: @email mentions a workspace member, tells them, and leaves unknown addresses as text', async () => {
    await workflow('wf_cmt_mention');
    const bo = await member('viewer', 'bo');
    const body = `Can @${bo.email.toUpperCase()}, or @stranger@example.org, check this?`;
    const made = thread((await comment('wf_cmt_mention', { node_id: 'say', body })).body);
    expect(made.mentions).toEqual([bo.email]);
    expect(made.mentions_you).toBe(false);
    expect(made.body).toBe(body);
    const seen = StepThreadList.parse(JSON.parse((await list('wf_cmt_mention', bo.auth)).body));
    expect(seen.threads[0]).toMatchObject({
      mentions_you: true,
      yours: false,
      author: 'Demo token',
    });
  });

  it('REQ-331: a viewer can comment and resolve; a key without workflows:read can not', async () => {
    await workflow('wf_cmt_scope');
    const viewer = await member('viewer', 'vi');
    const made = await comment('wf_cmt_scope', { node_id: 'say', body: 'Looks fine' }, viewer.auth);
    expect(made.statusCode).toBe(201);
    expect(thread(made.body)).toMatchObject({ author: viewer.email, yours: true });
    const others = thread((await comment('wf_cmt_scope', { node_id: 'say', body: 'Mine' })).body);
    const closed = await post(
      `/workflows/wf_cmt_scope/comments/${others.id}/resolve`,
      {},
      viewer.auth,
    );
    expect(closed.statusCode).toBe(200);
    expect(thread(closed.body)).toMatchObject({ resolved_by: viewer.email, yours: false });
    const key = CreatedApiKey.parse(
      JSON.parse((await post('/api-keys', { name: 'runner', scopes: ['runs:read'] })).body),
    );
    const bearer = { authorization: `Bearer ${key.key}` };
    expect((await list('wf_cmt_scope', bearer)).statusCode).toBe(403);
    expect((await comment('wf_cmt_scope', { node_id: 'say', body: 'x' }, bearer)).statusCode).toBe(
      403,
    );
    expect((await list('wf_cmt_scope', {})).statusCode).toBe(401);
  });

  it('REQ-331: a workflow with 1,000 comments refuses the next with comment_limit_reached', async () => {
    await workflow('wf_cmt_cap');
    const root = thread((await comment('wf_cmt_cap', { node_id: 'say', body: 'first' })).body);
    await h.tdb.pool.query(
      `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, thread_id, body, author, author_label)
       SELECT 'ws_default', 'wf_cmt_cap', 'cmt_' || lpad(to_hex(g), 24, '0'), 'say', $1, 'filler', 'demo_token', 'Demo token'
       FROM generate_series(1, 998) g`,
      [root.id],
    );
    // The thousandth still lands; the one after it doesn't.
    expect((await comment('wf_cmt_cap', { node_id: 'say', body: 'the last one' })).statusCode).toBe(
      201,
    );
    const refused = await comment('wf_cmt_cap', { node_id: 'say', body: 'one too many' });
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused.body).code).toBe('comment_limit_reached');
  });

  it('REQ-331: concurrent comments at the cap count one after another, so the cap holds', async () => {
    await workflow('wf_cmt_race');
    const root = thread((await comment('wf_cmt_race', { node_id: 'say', body: 'first' })).body);
    await h.tdb.pool.query(
      `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, thread_id, body, author, author_label)
       SELECT 'ws_default', 'wf_cmt_race', 'cmt_' || lpad(to_hex(g), 24, '0'), 'say', $1, 'filler', 'demo_token', 'Demo token'
       FROM generate_series(1, 997) g`,
      [root.id],
    );
    // 998 stored, so two more fit; eight at once must leave exactly 1,000.
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        comment('wf_cmt_race', { node_id: 'say', body: `racer ${String(i)}` }),
      ),
    );
    expect(answers.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect(answers.filter((r) => r.statusCode === 409)).toHaveLength(6);
    const n = await h.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workflow_comments WHERE workflow_id = 'wf_cmt_race'`,
    );
    expect(n.rows[0]?.n).toBe(1000);
  });

  it('REQ-331: two resolves at once both answer the first one to land, never overwriting it', async () => {
    await workflow('wf_cmt_twice');
    const [ana, bo] = await Promise.all([member('editor', 'ana'), member('editor', 'bo')]);
    const root = thread((await comment('wf_cmt_twice', { node_id: 'say', body: 'race' })).body);
    const url = `/workflows/wf_cmt_twice/comments/${root.id}/resolve`;
    // Hold the root so both requests read it open and queue on the UPDATE behind the lock.
    const holder = await h.tdb.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM workflow_comments WHERE id = $1 FOR UPDATE', [root.id]);
      const first = post(url, {}, ana.auth);
      await waitForLockWaiters(1);
      const second = post(url, {}, bo.auth);
      await waitForLockWaiters(2);
      await holder.query('COMMIT');
      const [a, b] = await Promise.all([first, second]);
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      const [ta, tb] = [thread(a.body), thread(b.body)];
      expect(ta.resolved_by).toBe(ana.email);
      expect(tb.resolved_by).toBe(ana.email);
      expect(tb.resolved_at).toBe(ta.resolved_at);
    } finally {
      holder.release();
    }
    // And a reopen racing a reopen: both answer it open.
    const reopen = `/workflows/wf_cmt_twice/comments/${root.id}/reopen`;
    const both = await Promise.all([post(reopen, {}, ana.auth), post(reopen, {}, bo.auth)]);
    expect(both.map((r) => thread(r.body).resolved_at)).toEqual([null, null]);
  });

  it('REQ-331: one list returns at most 1,100 comments', async () => {
    await workflow('wf_cmt_long');
    const root = thread((await comment('wf_cmt_long', { node_id: 'say', body: 'first' })).body);
    await h.tdb.pool.query(
      `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, thread_id, body, author, author_label)
       SELECT 'ws_default', 'wf_cmt_long', 'cmt_' || lpad(to_hex(g), 24, '0'), 'say', $1, 'filler', 'demo_token', 'Demo token'
       FROM generate_series(1, 1200) g`,
      [root.id],
    );
    const threads = StepThreadList.parse(JSON.parse((await list('wf_cmt_long')).body)).threads;
    expect(threads).toHaveLength(1);
    expect(threads[0]?.replies).toHaveLength(1099);
  });

  it('REQ-331: an API key comments under its name, and no answer carries a principal id', async () => {
    await workflow('wf_cmt_key');
    const key = CreatedApiKey.parse(
      JSON.parse(
        (await post('/api-keys', { name: 'review-bot', scopes: ['workflows:read'] })).body,
      ),
    );
    const bearer = { authorization: `Bearer ${key.key}` };
    const made = await comment('wf_cmt_key', { node_id: 'say', body: 'Automated note' }, bearer);
    expect(thread(made.body)).toMatchObject({ author: 'API key review-bot', yours: true });
    const listed = (await list('wf_cmt_key')).body;
    expect(listed).not.toMatch(/user:|api_key:|demo_token/);
    expect(made.body).not.toMatch(/user:|api_key:|demo_token/);
  });

  it('REQ-331: mentions count members only, up to 20, so unknown addresses never crowd one out', async () => {
    await workflow('wf_cmt_many');
    const strangers = Array.from({ length: 20 }, (_, i) => `@nobody${String(i)}@example.org`);
    const people = await Promise.all(
      Array.from({ length: 21 }, (_, i) => member('viewer', `m${String(i)}x`)),
    );
    const body = [...strangers, ...people.map((p) => `@${p.email}`)].join(' ');
    const made = thread((await comment('wf_cmt_many', { node_id: 'say', body })).body);
    expect(made.mentions).toEqual(people.slice(0, 20).map((p) => p.email));
  });

  it('REQ-331: an unknown workflow is a 404 and writes nothing', async () => {
    expect((await list('wf_cmt_none')).statusCode).toBe(404);
    expect((await comment('wf_cmt_none', { node_id: 'say', body: 'x' })).statusCode).toBe(404);
    const rows = await h.tdb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM workflow_comments WHERE workflow_id = 'wf_cmt_none'`,
    );
    expect(rows.rows[0]?.n).toBe('0');
  });

  it('REQ-331: deleting the workflow deletes its threads', async () => {
    await workflow('wf_cmt_gone');
    await comment('wf_cmt_gone', { node_id: 'say', body: 'bye' });
    await h.tdb.pool.query(`DELETE FROM workflows WHERE id = 'wf_cmt_gone'`);
    const rows = await h.tdb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM workflow_comments WHERE workflow_id = 'wf_cmt_gone'`,
    );
    expect(rows.rows[0]?.n).toBe('0');
  });

  it('REQ-331: the routes exist only in production with RELAY_STEP_COMMENTS on', async () => {
    for (const api of [off, graded]) {
      const res = await api.app.inject({
        method: 'GET',
        url: '/workflows/wf_any/comments',
        headers: AUTH,
      });
      expect(res.statusCode).toBe(404);
    }
  });
});

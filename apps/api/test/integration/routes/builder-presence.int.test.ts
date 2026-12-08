import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuilderPresence, CreatedApiKey } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = { RELAY_PROFILE: 'production', RELAY_BUILDER_PRESENCE: 'true' };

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

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Presence ${id}`,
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

type Auth = Record<string, string>;

async function workflow(id: string): Promise<void> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify(def(id)),
  });
  expect(res.statusCode).toBe(201);
}

async function key(name: string, scopes: readonly string[]): Promise<Auth> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/api-keys',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ name, scopes }),
  });
  expect(made.statusCode).toBe(201);
  return { authorization: `Bearer ${CreatedApiKey.parse(JSON.parse(made.body)).key}` };
}

const beat = (id: string, auth: Auth = AUTH, api = h) =>
  api.app.inject({ method: 'PUT', url: `/workflows/${id}/builder/presence`, headers: auth });

const lock = (id: string, auth: Auth = AUTH, takeOver?: boolean) =>
  h.app.inject({
    method: 'PUT',
    url: `/workflows/${id}/builder/lock`,
    headers: { ...auth, ...JSON_TYPE },
    payload: JSON.stringify(takeOver === undefined ? {} : { take_over: takeOver }),
  });

const leave = (id: string, auth: Auth = AUTH) =>
  h.app.inject({ method: 'DELETE', url: `/workflows/${id}/builder/presence`, headers: auth });

const view = (body: string): BuilderPresence => BuilderPresence.parse(JSON.parse(body));

/** Ages every row of a workflow by `seconds`, as if that much time had passed. */
async function age(id: string, seconds: number): Promise<void> {
  await h.tdb.pool.query(
    `UPDATE builder_presence SET seen_at = seen_at - make_interval(secs => $2) WHERE workflow_id = $1`,
    [id, seconds],
  );
  await h.tdb.pool.query(
    `UPDATE builder_locks SET expires_at = expires_at - make_interval(secs => $2) WHERE workflow_id = $1`,
    [id, seconds],
  );
}

describe('builder presence (REQ-330)', () => {
  it('REQ-330: a heartbeat lists everyone seen in the last 30 seconds, the caller marked as you', async () => {
    await workflow('wf_pres_list');
    const ana = await key('ana', ['workflows:read']);
    const first = await beat('wf_pres_list', ana);
    expect(first.statusCode).toBe(200);
    expect(view(first.body)).toEqual({
      viewers: [{ label: 'API key ana', editing: false, you: true }],
      lock: null,
      taken_from_you: false,
      heartbeat_seconds: 10,
    });
    const second = view((await beat('wf_pres_list')).body);
    expect(second.viewers).toEqual([
      { label: 'API key ana', editing: false, you: false },
      { label: 'Demo token', editing: false, you: true },
    ]);
    // Ana's tab went quiet: past the window she is gone from every list.
    await age('wf_pres_list', 31);
    await beat('wf_pres_list');
    expect(view((await beat('wf_pres_list')).body).viewers.map((v) => v.label)).toEqual([
      'Demo token',
    ]);
  });

  it('REQ-330: the first editor takes the lock and a second editor is told who holds it, not given it', async () => {
    await workflow('wf_pres_lock');
    const bo = await key('bo', ['workflows:read', 'workflows:write']);
    const mine = view((await lock('wf_pres_lock')).body);
    expect(mine.lock).toMatchObject({ label: 'Demo token', yours: true });
    expect(mine.viewers).toEqual([{ label: 'Demo token', editing: true, you: true }]);

    const theirs = await lock('wf_pres_lock', bo);
    expect(theirs.statusCode).toBe(200);
    const seen = view(theirs.body);
    expect(seen.lock).toMatchObject({ label: 'Demo token', yours: false });
    expect(seen.taken_from_you).toBe(false);
    expect(seen.viewers).toEqual([
      { label: 'API key bo', editing: false, you: true },
      { label: 'Demo token', editing: true, you: false },
    ]);
    // Extending keeps it, and moves the expiry on.
    const before = Date.parse(mine.lock?.expires_at ?? '');
    const again = view((await lock('wf_pres_lock')).body);
    expect(again.lock?.yours).toBe(true);
    expect(Date.parse(again.lock?.expires_at ?? '')).toBeGreaterThanOrEqual(before);
  });

  it('REQ-330: take over moves the lock and tells the old holder once, on its next heartbeat', async () => {
    await workflow('wf_pres_take');
    const cy = await key('cy', ['workflows:read', 'workflows:write']);
    await lock('wf_pres_take');
    const took = view((await lock('wf_pres_take', cy, true)).body);
    expect(took.lock).toMatchObject({ label: 'API key cy', yours: true });

    const told = view((await beat('wf_pres_take')).body);
    expect(told.lock).toMatchObject({ label: 'API key cy', yours: false });
    expect(told.taken_from_you).toBe(true);
    expect(told.viewers).toEqual([
      { label: 'API key cy', editing: true, you: false },
      { label: 'Demo token', editing: false, you: true },
    ]);
    // Told once: the next heartbeat no longer repeats it while cy keeps the lock.
    await lock('wf_pres_take', cy);
    expect(view((await beat('wf_pres_take')).body).taken_from_you).toBe(false);
    // Taking it back clears the notice for both sides.
    const back = view((await lock('wf_pres_take', AUTH, true)).body);
    expect(back.lock?.yours).toBe(true);
    expect(back.taken_from_you).toBe(false);
  });

  it('REQ-330: an expired lock is free for the next editor without take over', async () => {
    await workflow('wf_pres_expire');
    const di = await key('di', ['workflows:read', 'workflows:write']);
    await lock('wf_pres_expire');
    await age('wf_pres_expire', 31);
    expect(view((await beat('wf_pres_expire', di)).body).lock).toBeNull();
    const next = view((await lock('wf_pres_expire', di)).body);
    expect(next.lock).toMatchObject({ label: 'API key di', yours: true });
    // It was free, not taken: the old holder gets no notice.
    expect(view((await beat('wf_pres_expire')).body).taken_from_you).toBe(false);
  });

  it('REQ-330: a holder that claims its own lapsed lock again starts clean, with no stale notice', async () => {
    await workflow('wf_pres_relapse');
    const jo = await key('jo', ['workflows:read', 'workflows:write']);
    await lock('wf_pres_relapse');
    await lock('wf_pres_relapse', jo, true);
    // Jo's lock lapses before the old holder's tab heartbeats, then Jo claims it again.
    await age('wf_pres_relapse', 31);
    expect(view((await lock('wf_pres_relapse', jo)).body).lock?.yours).toBe(true);
    // Nobody took it from the demo token this time, so it isn't told so.
    expect(view((await beat('wf_pres_relapse')).body).taken_from_you).toBe(false);
  });

  it('REQ-330: one read lists at most 50 viewers', async () => {
    await workflow('wf_pres_crowd');
    await h.tdb.pool.query(
      `INSERT INTO builder_presence (workspace_id, workflow_id, principal, label)
       SELECT 'ws_default', 'wf_pres_crowd', 'user:u' || i, 'Viewer ' || lpad(i::text, 2, '0')
       FROM generate_series(1, 60) AS i`,
    );
    expect(view((await beat('wf_pres_crowd')).body).viewers).toHaveLength(50);
  });

  it('REQ-330: two editors claiming a free lock at once leave exactly one holder', async () => {
    await workflow('wf_pres_race');
    const keys = await Promise.all(
      ['e1', 'e2', 'e3', 'e4'].map((n) => key(n, ['workflows:read', 'workflows:write'])),
    );
    const answers = await Promise.all(keys.map((k) => lock('wf_pres_race', k)));
    const views = answers.map((r) => view(r.body));
    expect(views.filter((v) => v.lock?.yours === true)).toHaveLength(1);
    expect(new Set(views.map((v) => v.lock?.label)).size).toBe(1);
  });

  it('REQ-330: leaving while a lock claim runs for the same caller finishes both without a deadlock', async () => {
    await workflow('wf_pres_order');
    await lock('wf_pres_order');
    for (let i = 0; i < 10; i += 1) {
      const [claimed, left] = await Promise.all([lock('wf_pres_order'), leave('wf_pres_order')]);
      expect(claimed.statusCode).toBe(200);
      expect(left.statusCode).toBe(204);
    }
  });

  it('REQ-330: leaving drops the caller and lets go of its lock', async () => {
    await workflow('wf_pres_leave');
    const fe = await key('fe', ['workflows:read', 'workflows:write']);
    await lock('wf_pres_leave');
    await beat('wf_pres_leave', fe);
    expect((await leave('wf_pres_leave')).statusCode).toBe(204);
    const after = view((await beat('wf_pres_leave', fe)).body);
    expect(after.lock).toBeNull();
    expect(after.viewers.map((v) => v.label)).toEqual(['API key fe']);
  });

  it('REQ-330: the lock is soft, so a save by someone else still lands while it is held', async () => {
    await workflow('wf_pres_soft');
    const gi = await key('gi', ['workflows:read', 'workflows:write']);
    await lock('wf_pres_soft');
    const save = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_pres_soft',
      headers: { ...gi, ...JSON_TYPE },
      payload: JSON.stringify({ ...def('wf_pres_soft'), name: 'Saved anyway' }),
    });
    expect(save.statusCode).toBe(200);
  });

  it('REQ-330: viewing needs workflows:read, taking the lock needs workflows:write', async () => {
    await workflow('wf_pres_scope');
    const reader = await key('reader', ['workflows:read']);
    expect((await beat('wf_pres_scope', reader)).statusCode).toBe(200);
    expect((await lock('wf_pres_scope', reader)).statusCode).toBe(403);
    const writer = await key('writer', ['workflows:write']);
    expect((await leave('wf_pres_scope', writer)).statusCode).toBe(403);
    expect((await beat('wf_pres_scope', {})).statusCode).toBe(401);
  });

  it('REQ-330: a workflow that does not exist is a 404 and writes nothing', async () => {
    expect((await beat('wf_pres_none')).statusCode).toBe(404);
    expect((await lock('wf_pres_none')).statusCode).toBe(404);
    expect((await leave('wf_pres_none')).statusCode).toBe(404);
    const rows = await h.tdb.pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM builder_presence WHERE workflow_id = 'wf_pres_none')
            + (SELECT count(*) FROM builder_locks WHERE workflow_id = 'wf_pres_none') AS n`,
    );
    expect(rows.rows[0]?.n).toBe('0');
  });

  it('REQ-330: the routes exist only in production with RELAY_BUILDER_PRESENCE on', async () => {
    expect((await beat('wf_any', AUTH, off)).statusCode).toBe(404);
    expect((await beat('wf_any', AUTH, graded)).statusCode).toBe(404);
  });
});

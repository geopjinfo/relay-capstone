import { expect, it } from 'vitest';
import { SetupResponse, type WorkspaceRole } from '@relay/contract';
import { createSessionRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const env = {
  RELAY_PROFILE: 'production',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_SETUP_WIZARD: 'true',
};
const path = '/workspace/setup';

/** A session row for a new member with `role`, so the test skips login (REQ-211 covers it). */
async function signIn(h: ApiHarness, name: string, role: WorkspaceRole) {
  const minted = mintSessionToken();
  const [cookie] = sessionCookie(minted.token, 60).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  const userId = `usr_${name}`;
  await h.db
    .insertInto('users')
    .values({ id: userId, email: `${name}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: userId, role })
    .execute();
  await createSessionRepository(h.db).create({
    id: `ses_${name}`,
    tokenSha256: minted.tokenSha256,
    userId,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  return { userId, headers: { cookie, 'x-relay-csrf': '1' } };
}

const write = (app: ApiHarness['app'], headers: Record<string, string>, payload: object) =>
  app.inject({ method: 'PUT', url: path, headers, payload });

it('REQ-431: setup survives an API restart and concurrent completion creates one draft', async () => {
  const database = await createTestDatabase();
  let owner: Awaited<ReturnType<typeof signIn>>;
  try {
    const first = await startApi({ env, database });
    try {
      owner = await signIn(first, 'first_owner', 'owner');
      const { headers } = owner;
      expect(
        (await write(first.app, headers, { action: 'name', version: 0, name: 'Operations' }))
          .statusCode,
      ).toBe(200);
      expect((await write(first.app, headers, { action: 'skip', version: 1 })).statusCode).toBe(
        200,
      );
    } finally {
      await first.close();
    }

    const { headers } = owner;
    const second = await startApi({ env, database });
    try {
      const read = await second.app.inject({ url: path, headers });
      expect(SetupResponse.parse(read.json())).toMatchObject({
        name: 'Operations',
        progress: { step: 'sign_in', paused: true, version: 2 },
      });
      for (const [version, action] of [
        [2, 'resume'],
        [3, 'check_sign_in'],
        [4, 'continue'],
      ] as const) {
        expect((await write(second.app, headers, { action, version })).statusCode).toBe(200);
      }
      const payload = { action: 'finish', version: 5, choice: 'showcase' };
      const results = await Promise.all([
        write(second.app, headers, payload),
        write(second.app, headers, payload),
      ]);
      expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
      const stored = await second.db
        .selectFrom('workflows')
        .select(['id', 'status', 'definition'])
        .execute();
      expect(stored).toHaveLength(1);
      // REQ-571: the starter is created under production, so it masks like any new workflow.
      expect(stored[0]?.definition).toMatchObject({
        redaction: { patterns: ['email', 'phone', 'card'] },
      });
      const done = await second.app.inject({ url: path, headers });
      expect(SetupResponse.parse(done.json())).toMatchObject({
        name: 'Operations',
        progress: { step: 'complete', workflow_id: stored[0]?.id },
      });
      expect(stored[0]?.status).toBe('draft');
      const publish = await second.app.inject({
        method: 'POST',
        url: `/workflows/${stored[0]?.id ?? ''}/publish`,
        headers,
      });
      expect(publish.statusCode).toBe(200);
    } finally {
      await second.close();
    }
  } finally {
    await database.drop();
  }
});

it('REQ-431: only an owner of a workspace with no workflows gets setup, and each step is audited', async () => {
  const h = await startApi({ env });
  try {
    const owner = await signIn(h, 'owner', 'owner');
    const admin = await signIn(h, 'admin', 'admin');

    const asAdmin = await h.app.inject({ url: path, headers: admin.headers });
    expect(SetupResponse.parse(asAdmin.json())).toEqual({
      name: 'Default workspace',
      progress: null,
    });
    expect((await write(h.app, admin.headers, { action: 'skip', version: 0 })).statusCode).toBe(
      403,
    );

    // Two first writes race on the insert; ON CONFLICT DO NOTHING turns the loser into a 409.
    const first = await Promise.all([
      write(h.app, owner.headers, { action: 'name', version: 0, name: 'Support' }),
      write(h.app, owner.headers, { action: 'name', version: 0, name: 'Support' }),
    ]);
    expect(first.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    // The name is shared with every member, while progress stays with owners.
    expect(
      SetupResponse.parse((await h.app.inject({ url: path, headers: admin.headers })).json()),
    ).toEqual({ name: 'Support', progress: null });

    // The runtime settings list reads only its own keys, so the setup row doesn't leak into it.
    const runtime = await h.app.inject({ url: '/settings/runtime', headers: owner.headers });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.body).not.toContain('first_run_setup');

    for (const [version, action] of [
      [1, 'check_sign_in'],
      [2, 'continue'],
    ] as const) {
      expect((await write(h.app, owner.headers, { action, version })).statusCode).toBe(200);
    }
    const finish = await write(h.app, owner.headers, {
      action: 'finish',
      version: 3,
      choice: 'blank',
    });
    expect(finish.statusCode).toBe(200);
    const workflowId = SetupResponse.parse(finish.json()).progress?.workflow_id;
    expect(workflowId).toMatch(/^wf_/);

    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'area', 'action', 'target_id'])
      .where('target_id', 'in', ['first_run_setup', workflowId ?? ''])
      .orderBy('id')
      .execute();
    expect(audit).toEqual([
      ...Array.from({ length: 3 }, () => ({
        actor_id: owner.userId,
        area: 'data',
        action: 'setting_changed',
        target_id: 'first_run_setup',
      })),
      { actor_id: owner.userId, area: 'workflows', action: 'created', target_id: workflowId },
      {
        actor_id: owner.userId,
        area: 'data',
        action: 'setting_changed',
        target_id: 'first_run_setup',
      },
    ]);

    // Completion is final: the prompt stays suppressed and no further action moves it.
    expect((await write(h.app, owner.headers, { action: 'resume', version: 4 })).statusCode).toBe(
      409,
    );
    expect(
      SetupResponse.parse((await h.app.inject({ url: path, headers: owner.headers })).json()),
    ).toMatchObject({ progress: { step: 'complete', paused: false, version: 4 } });
  } finally {
    await h.close();
  }
});

it('REQ-431: a workspace that already has workflows is not offered setup', async () => {
  const h = await startApi({ env });
  try {
    await h.seed();
    const owner = await signIn(h, 'seeded_owner', 'owner');
    expect(
      SetupResponse.parse((await h.app.inject({ url: path, headers: owner.headers })).json()),
    ).toEqual({ name: 'Default workspace', progress: null });
    expect(
      (await write(h.app, owner.headers, { action: 'name', version: 0, name: 'Late' })).statusCode,
    ).toBe(409);
    const rows = await h.db
      .selectFrom('workspace_settings')
      .select('key')
      .where('key', '=', 'first_run_setup')
      .execute();
    expect(rows).toEqual([]);
  } finally {
    await h.close();
  }
});

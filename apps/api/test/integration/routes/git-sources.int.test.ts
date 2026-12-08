import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, GitSourceResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const WF = 'wf_slow_fulfillment';
const COMMIT = 'a'.repeat(40);
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const link = (extra: Record<string, unknown> = {}) => ({
  repository: 'https://github.com/acme/flows',
  path: `relay/workflows/${WF}.json`,
  ref: 'main',
  commit: COMMIT,
  ...extra,
});

describe('workflows kept in Git (production, RELAY_GIT_WORKFLOWS)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_GIT_WORKFLOWS: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const gitSource = (method: 'GET' | 'PUT' | 'DELETE', payload?: unknown, wf = WF) =>
    h.app.inject({
      method,
      url: `/workflows/${wf}/git-source`,
      headers: payload === undefined ? AUTH : { ...AUTH, ...JSON_TYPE },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
  const definition = async (): Promise<unknown> => {
    const res = await h.app.inject({ method: 'GET', url: `/workflows/${WF}`, headers: AUTH });
    expect(res.statusCode, res.body).toBe(200);
    const parsed: unknown = JSON.parse(res.body);
    if (typeof parsed !== 'object' || parsed === null || !('definition' in parsed)) {
      throw new Error('no definition');
    }
    return parsed.definition;
  };
  const update = async (commit?: string) =>
    h.app.inject({
      method: 'PUT',
      url: `/workflows/${WF}`,
      headers: {
        ...AUTH,
        ...JSON_TYPE,
        ...(commit === undefined ? {} : { 'relay-git-commit': commit }),
      },
      payload: JSON.stringify(await definition()),
    });
  const publish = (commit?: string) =>
    h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/publish`,
      headers: { ...AUTH, ...(commit === undefined ? {} : { 'relay-git-commit': commit }) },
    });
  const auditOf = (action: string) =>
    h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', WF)
      .where('action', '=', action)
      .orderBy('id', 'desc')
      .execute();

  it('REQ-504: links a workflow to its file and reads the link back with a file url', async () => {
    const none = await gitSource('GET');
    expect(none.statusCode, none.body).toBe(200);
    expect(GitSourceResponse.parse(JSON.parse(none.body)).git).toBeNull();

    const set = await gitSource('PUT', link());
    expect(set.statusCode, set.body).toBe(200);
    const got = GitSourceResponse.parse(JSON.parse((await gitSource('GET')).body)).git;
    expect(got).toMatchObject({
      workflow_id: WF,
      repository: 'https://github.com/acme/flows',
      path: `relay/workflows/${WF}.json`,
      ref: 'main',
      commit: COMMIT,
      file_url: `https://github.com/acme/flows/blob/${COMMIT}/relay/workflows/${WF}.json`,
      updated_by: 'demo-token',
    });
    expect((await auditOf('git_linked'))[0]?.summary).toMatchObject({
      repository: 'https://github.com/acme/flows',
      git_commit: COMMIT,
    });
  });

  it('REQ-504: a managed workflow refuses edits, publish and rollback that name no commit', async () => {
    expect((await gitSource('PUT', link())).statusCode).toBe(200);
    const edit = await update();
    expect(edit.statusCode, edit.body).toBe(409);
    expect(errorOf(edit.body).code).toBe('workflow_managed_in_git');
    expect(errorOf(edit.body).message).toContain('https://github.com/acme/flows');
    // A malformed commit names none.
    expect((await update('abc123')).statusCode).toBe(409);
    expect((await publish()).statusCode).toBe(409);
    const back = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/versions/1/rollback`,
      headers: AUTH,
    });
    expect(back.statusCode, back.body).toBe(409);
    expect(errorOf(back.body).code).toBe('workflow_managed_in_git');
  });

  it('REQ-504: a deploy that names its commit goes through and the audit keeps the commit', async () => {
    expect((await gitSource('PUT', link())).statusCode).toBe(200);
    const commit = 'b'.repeat(40);
    const edit = await update(commit);
    expect(edit.statusCode, edit.body).toBe(200);
    const pub = await publish(commit);
    expect(pub.statusCode, pub.body).toBe(200);
    expect((await auditOf('updated'))[0]?.summary).toMatchObject({ git_commit: commit });
    expect((await auditOf('published'))[0]?.summary).toMatchObject({ git_commit: commit });
  });

  it('REQ-504: detaching lets the console edit again and is audited once', async () => {
    expect((await gitSource('PUT', link())).statusCode).toBe(200);
    const off = await gitSource('DELETE');
    expect(off.statusCode, off.body).toBe(204);
    expect((await gitSource('DELETE')).statusCode).toBe(204);
    expect(GitSourceResponse.parse(JSON.parse((await gitSource('GET')).body)).git).toBeNull();
    const edit = await update();
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await auditOf('updated'))[0]?.summary).not.toHaveProperty('git_commit');
    const unlinked = await auditOf('git_unlinked');
    expect(unlinked).toHaveLength(1);
    expect(unlinked[0]?.summary).toMatchObject({ git_commit: COMMIT });
  });

  it('REQ-504: a rollback of a managed workflow goes through with a commit and audits it', async () => {
    expect((await gitSource('PUT', link())).statusCode).toBe(200);
    const commit = 'c'.repeat(40);
    const back = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/versions/1/rollback`,
      headers: { ...AUTH, 'relay-git-commit': commit },
    });
    expect(back.statusCode, back.body).toBe(200);
    expect((await auditOf('rolled_back'))[0]?.summary).toMatchObject({ git_commit: commit });
  });

  it('REQ-504: a builder draft commit of a managed workflow needs the commit header', async () => {
    const id = 'wf_git_builder';
    const def = (message: string) => ({
      id,
      name: 'Git builder',
      trigger: { type: 'webhook', secret: 's'.repeat(24) },
      entry: 'say',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
      ],
    });
    const created = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify(def('one')),
    });
    expect(created.statusCode, created.body).toBe(201);
    expect((await gitSource('PUT', link(), id)).statusCode).toBe(200);
    const draft = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${id}/builder/draft`,
      headers: { ...AUTH, ...JSON_TYPE, 'if-match': '0' },
      payload: JSON.stringify({
        definition: def('two'),
        ui: { schema: 1, nodes: {}, notes: [], groups: [] },
      }),
    });
    expect(draft.statusCode, draft.body).toBe(200);
    const commit = (headers: Record<string, string> = {}) =>
      h.app.inject({
        method: 'POST',
        url: `/workflows/${id}/builder/draft/commit`,
        headers: { ...AUTH, ...JSON_TYPE, 'if-match': '1', ...headers },
        payload: '{}',
      });
    const refused = await commit();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused.body).code).toBe('workflow_managed_in_git');
    const done = await commit({ 'relay-git-commit': 'd'.repeat(40) });
    expect(done.statusCode, done.body).toBe(200);
  });

  it('REQ-504: refuses a bad link and an unknown workflow', async () => {
    for (const bad of [
      link({ repository: 'http://github.com/acme/flows' }),
      link({ repository: 'https://user:token@github.com/acme/flows' }),
      link({ repository: 'https://github.com/acme/flows?tab=x' }),
      link({ repository: `https://github.com/${'a'.repeat(500)}` }),
      link({ ref: 'main branch' }),
      link({ path: '../flows.json' }),
      link({ commit: 'B'.repeat(40) }),
      link({ extra: true }),
    ]) {
      const res = await gitSource('PUT', bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await gitSource('GET', undefined, 'wf_nope')).statusCode).toBe(404);
    expect((await gitSource('PUT', link(), 'wf_nope')).statusCode).toBe(404);
    expect((await gitSource('DELETE', undefined, 'wf_nope')).statusCode).toBe(404);
  });
});

describe('workflows kept in Git, flag off', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-504: has no git-source routes and ignores the commit header', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: `/workflows/${WF}/git-source`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(404);
    // A link written behind the api's back does nothing while the flag is off.
    await h.db
      .insertInto('workflow_git_sources')
      .values({
        workspace_id: 'ws_default',
        workflow_id: WF,
        repository: 'https://github.com/acme/flows',
        path: 'relay/workflows/x.json',
        ref: 'main',
        commit_sha: COMMIT,
        updated_by: 'usr_x',
      })
      .execute();
    const plain = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/publish`,
      headers: AUTH,
    });
    expect(plain.statusCode, plain.body).toBe(200);
    const pub = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/publish`,
      headers: { ...AUTH, 'relay-git-commit': COMMIT },
    });
    expect(pub.statusCode, pub.body).toBe(200);
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', WF)
      .where('action', '=', 'published')
      .execute();
    expect(audit.at(-1)?.summary).not.toHaveProperty('git_commit');
  });
});

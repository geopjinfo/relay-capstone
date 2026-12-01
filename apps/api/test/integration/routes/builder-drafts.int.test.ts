import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { BuilderDraftResponse, BuilderView, ErrorBody, REDACTED, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const SECRET = 'whsec_drafts_1';

let prod: ApiHarness;
let live: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, live, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LIVE_EDIT: 'true' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), live.close(), graded.close()]);
});

function def(id: string, message: string, nodeId = 'say'): Record<string, unknown> {
  return {
    id,
    name: `Drafts ${id}`,
    trigger: { type: 'webhook', secret: SECRET },
    entry: nodeId,
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: nodeId, type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
    ],
  };
}

const ui = (nodeId = 'say') => ({
  schema: 1,
  nodes: { [nodeId]: { x: 5, y: 6, label: 'Tell the team' } },
  notes: [],
  groups: [],
});

const call = (
  h: ApiHarness,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  url: string,
  opts: { payload?: unknown; ifMatch?: string } = {},
) =>
  h.app.inject({
    method,
    url,
    headers: {
      ...(opts.payload === undefined ? AUTH : JSON_HEADERS),
      ...(opts.ifMatch === undefined ? {} : { 'if-match': opts.ifMatch }),
    },
    ...(opts.payload === undefined ? {} : { payload: JSON.stringify(opts.payload) }),
  });

const saveDraft = (
  h: ApiHarness,
  id: string,
  definition: unknown,
  ifMatch: string,
  layout = ui(),
) =>
  call(h, 'PUT', `/workflows/${id}/builder/draft`, {
    payload: { definition, ui: layout },
    ifMatch,
  });
const readDraft = async (h: ApiHarness, id: string) =>
  BuilderDraftResponse.parse(
    JSON.parse((await call(h, 'GET', `/workflows/${id}/builder/draft`)).body),
  );
const commit = (h: ApiHarness, id: string, ifMatch: string) =>
  call(h, 'POST', `/workflows/${id}/builder/draft/commit`, { payload: {}, ifMatch });
const readWorkflow = async (h: ApiHarness, id: string) =>
  Workflow.parse(JSON.parse((await call(h, 'GET', `/workflows/${id}`)).body));
const layoutOf = async (h: ApiHarness, id: string) => {
  const v = BuilderView.parse(JSON.parse((await call(h, 'GET', `/workflows/${id}/builder`)).body));
  return { ui: v.ui, revision: v.revision };
};
const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;
const fire = (h: ApiHarness, id: string) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': SECRET },
    payload: '{}',
  });

async function publishedWorkflow(h: ApiHarness, id: string): Promise<void> {
  expect((await call(h, 'POST', '/workflows', { payload: def(id, 'one') })).statusCode).toBe(201);
  expect((await call(h, 'POST', `/workflows/${id}/publish`, { payload: {} })).statusCode).toBe(200);
}

describe('builder drafts and autosave', () => {
  it('REQ-314: autosave on a published workflow never touches it, and its hooks keep answering 202', async () => {
    await publishedWorkflow(prod, 'wf_d_pin');
    const before = await readWorkflow(prod, 'wf_d_pin');
    expect(await readDraft(prod, 'wf_d_pin')).toEqual({ draft: null, commit_unpublishes: true });

    const half = { id: 'wf_d_pin', nodes: [{ id: 'say', type: 'notify' }] };
    const saved = await saveDraft(prod, 'wf_d_pin', half, '0');
    expect(saved.statusCode).toBe(200);
    expect(BuilderDraftResponse.parse(JSON.parse(saved.body)).draft).toMatchObject({
      definition: half,
      revision: 1,
      stale: false,
    });
    const again = await saveDraft(prod, 'wf_d_pin', def('wf_d_pin', 'two'), '1');
    expect(again.statusCode).toBe(200);

    expect(await readWorkflow(prod, 'wf_d_pin')).toEqual(before);
    expect((await fire(prod, 'wf_d_pin')).statusCode).toBe(202);
  });

  it('REQ-314: a stale revision is 409 revision_conflict, and of two saves of one revision one lands', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_rev', 'one') })).statusCode,
    ).toBe(201);
    const first = await Promise.all([
      saveDraft(prod, 'wf_d_rev', def('wf_d_rev', 'a'), '0'),
      saveDraft(prod, 'wf_d_rev', def('wf_d_rev', 'b'), '0'),
    ]);
    expect(first.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const later = await Promise.all([
      saveDraft(prod, 'wf_d_rev', def('wf_d_rev', 'c'), '1'),
      saveDraft(prod, 'wf_d_rev', def('wf_d_rev', 'd'), '1'),
    ]);
    expect(later.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const stale = await saveDraft(prod, 'wf_d_rev', def('wf_d_rev', 'e'), '1');
    expect(errorCode(stale.body)).toBe('revision_conflict');
    expect((await readDraft(prod, 'wf_d_rev')).draft?.revision).toBe(2);
    expect(errorCode((await commit(prod, 'wf_d_rev', '1')).body)).toBe('revision_conflict');
  });

  it('REQ-314: commit writes the definition and the layout under renamed ids in one go, then drops the draft', async () => {
    await publishedWorkflow(prod, 'wf_d_commit');
    // The editor saw the secret as [Redacted] and sends it back that way.
    const edited = {
      ...def('wf_d_commit', 'two', 'tell'),
      trigger: { type: 'webhook', secret: REDACTED },
    };
    expect((await saveDraft(prod, 'wf_d_commit', edited, '0', ui('tell'))).statusCode).toBe(200);
    const res = await commit(prod, 'wf_d_commit', '1');
    expect(res.statusCode).toBe(200);
    const view = BuilderView.parse(JSON.parse(res.body));
    // D-024 without live edit: the edit takes a published workflow back to draft.
    expect(view.workflow.status).toBe('draft');
    expect(view.workflow.definition.nodes.map((n) => n.id)).toEqual(['tell']);
    expect(view.ui.nodes).toEqual({ tell: { x: 5, y: 6, label: 'Tell the team' } });
    expect(view.revision).toBe(1);
    expect(await readDraft(prod, 'wf_d_commit')).toEqual({
      draft: null,
      commit_unpublishes: false,
    });
    const builder = BuilderView.parse(
      JSON.parse((await call(prod, 'GET', '/workflows/wf_d_commit/builder')).body),
    );
    expect(builder.ui.nodes).toEqual({ tell: { x: 5, y: 6, label: 'Tell the team' } });
    // The stored secret came back through the [Redacted] placeholder the editor saw.
    const secret = await sql<{ s: string }>`
      SELECT definition #>> '{trigger,secret}' AS s FROM workflows WHERE id = 'wf_d_commit'`.execute(
      prod.db,
    );
    expect(secret.rows[0]?.s).toBe(SECRET);
  });

  it('REQ-314: under live edit a commit keeps the published version serving', async () => {
    await publishedWorkflow(live, 'wf_d_live');
    expect((await readDraft(live, 'wf_d_live')).commit_unpublishes).toBe(false);
    expect((await saveDraft(live, 'wf_d_live', def('wf_d_live', 'two'), '0')).statusCode).toBe(200);
    const view = BuilderView.parse(JSON.parse((await commit(live, 'wf_d_live', '1')).body));
    expect(view.workflow.status).toBe('published');
    expect((await fire(live, 'wf_d_live')).statusCode).toBe(202);
  });

  it('REQ-314: commit refuses a draft that is not a definition yet or started before another edit', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_bad', 'one') })).statusCode,
    ).toBe(201);
    expect((await saveDraft(prod, 'wf_d_bad', { id: 'wf_d_bad', nodes: [] }, '0')).statusCode).toBe(
      200,
    );
    const original = await readWorkflow(prod, 'wf_d_bad');
    const layoutBefore = await layoutOf(prod, 'wf_d_bad');
    const half = await commit(prod, 'wf_d_bad', '1');
    expect(half.statusCode).toBe(400);
    expect(errorCode(half.body)).toBe('invalid_request');
    // Nothing written: the workflow, its layout and the draft are as they were.
    expect(await readWorkflow(prod, 'wf_d_bad')).toEqual(original);
    expect(await layoutOf(prod, 'wf_d_bad')).toEqual(layoutBefore);
    expect((await readDraft(prod, 'wf_d_bad')).draft?.revision).toBe(1);

    expect((await saveDraft(prod, 'wf_d_bad', def('wf_d_bad', 'draft'), '1')).statusCode).toBe(200);
    // Someone edits the workflow directly after the draft started.
    expect(
      (await call(prod, 'PUT', '/workflows/wf_d_bad', { payload: def('wf_d_bad', 'direct') }))
        .statusCode,
    ).toBe(200);
    expect((await readDraft(prod, 'wf_d_bad')).draft?.stale).toBe(true);
    const changed = await commit(prod, 'wf_d_bad', '2');
    expect(changed.statusCode).toBe(409);
    expect(errorCode(changed.body)).toBe('workflow_changed');
    const wf = await readWorkflow(prod, 'wf_d_bad');
    expect(JSON.stringify(wf.definition)).toContain('direct');
    expect(await layoutOf(prod, 'wf_d_bad')).toEqual(layoutBefore);
    expect((await readDraft(prod, 'wf_d_bad')).draft).toMatchObject({ revision: 2, stale: true });
  });

  it('REQ-314: a draft definition over the 1 MiB PUT /workflows/{id} takes is refused on save', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_big', 'one') })).statusCode,
    ).toBe(201);
    const big = { ...def('wf_d_big', 'one'), description: 'x'.repeat(1_100_000) };
    const res = await saveDraft(prod, 'wf_d_big', big, '0');
    expect(res.statusCode).toBe(413);
    expect(errorCode(res.body)).toBe('payload_too_large');
    expect((await readDraft(prod, 'wf_d_big')).draft).toBeNull();
  });

  it('REQ-314: a publish alone does not make a draft stale', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_pub', 'one') })).statusCode,
    ).toBe(201);
    expect((await saveDraft(prod, 'wf_d_pub', def('wf_d_pub', 'two'), '0')).statusCode).toBe(200);
    expect(
      (await call(prod, 'POST', '/workflows/wf_d_pub/publish', { payload: {} })).statusCode,
    ).toBe(200);
    expect((await readDraft(prod, 'wf_d_pub')).draft?.stale).toBe(false);
    expect((await commit(prod, 'wf_d_pub', '1')).statusCode).toBe(200);
  });

  it('REQ-314: a draft reads back redacted, and a secret typed into it survives a save of the placeholder', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_sec', 'one') })).statusCode,
    ).toBe(201);
    const typed = {
      ...def('wf_d_sec', 'one'),
      trigger: { type: 'webhook', secret: 'whsec_typed_2' },
    };
    expect((await saveDraft(prod, 'wf_d_sec', typed, '0')).statusCode).toBe(200);
    const shown = await readDraft(prod, 'wf_d_sec');
    expect(JSON.stringify(shown)).not.toContain('whsec_');
    expect((await saveDraft(prod, 'wf_d_sec', shown.draft?.definition, '1')).statusCode).toBe(200);
    expect((await commit(prod, 'wf_d_sec', '2')).statusCode).toBe(200);
    const secret = await sql<{ s: string }>`
      SELECT definition #>> '{trigger,secret}' AS s FROM workflows WHERE id = 'wf_d_sec'`.execute(
      prod.db,
    );
    expect(secret.rows[0]?.s).toBe('whsec_typed_2');
  });

  it('REQ-314: discard deletes the draft at its revision only', async () => {
    expect(
      (await call(prod, 'POST', '/workflows', { payload: def('wf_d_drop', 'one') })).statusCode,
    ).toBe(201);
    expect((await saveDraft(prod, 'wf_d_drop', def('wf_d_drop', 'x'), '0')).statusCode).toBe(200);
    expect(
      (await call(prod, 'DELETE', '/workflows/wf_d_drop/builder/draft', { ifMatch: '2' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await call(prod, 'DELETE', '/workflows/wf_d_drop/builder/draft', { ifMatch: '1' }))
        .statusCode,
    ).toBe(204);
    expect((await readDraft(prod, 'wf_d_drop')).draft).toBeNull();
  });

  it('REQ-314: unknown workflows are 404, and the graded profile has no draft routes', async () => {
    expect((await call(prod, 'GET', '/workflows/wf_d_none/builder/draft')).statusCode).toBe(404);
    expect((await saveDraft(prod, 'wf_d_none', {}, '0')).statusCode).toBe(404);
    expect(
      (await call(graded, 'POST', '/workflows', { payload: def('wf_d_g', 'one') })).statusCode,
    ).toBe(201);
    expect((await call(graded, 'GET', '/workflows/wf_d_g/builder/draft')).statusCode).toBe(404);
    expect((await saveDraft(graded, 'wf_d_g', def('wf_d_g', 'x'), '0')).statusCode).toBe(404);
    expect((await commit(graded, 'wf_d_g', '1')).statusCode).toBe(404);
  });
});

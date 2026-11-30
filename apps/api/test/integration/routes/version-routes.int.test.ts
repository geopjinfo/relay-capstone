import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  ErrorBody,
  TriggerResponse,
  VersionDetail,
  VersionList,
  Workflow,
  WorkflowDiff,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

function def(id: string, message: string): Record<string, unknown> {
  return {
    id,
    name: `Versions ${id}`,
    trigger: { type: 'webhook', secret: 'whsec_versions_1' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
    ],
  };
}

const send = (h: ApiHarness, method: 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

/** A workflow published twice: version 1 says `one`, version 2 says `two`. */
async function twoVersions(h: ApiHarness, id: string): Promise<void> {
  expect((await send(h, 'POST', '/workflows', def(id, 'one'))).statusCode).toBe(201);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
  expect((await send(h, 'PUT', `/workflows/${id}`, def(id, 'two'))).statusCode).toBe(200);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

describe('version history, diff and rollback', () => {
  it('REQ-221: the history lists versions newest first, marks the serving one, and pages on the number', async () => {
    await twoVersions(prod, 'wf_t_hist');
    const all = VersionList.parse(
      JSON.parse((await get(prod, '/workflows/wf_t_hist/versions')).body),
    );
    expect(all).toMatchObject({
      workflow_id: 'wf_t_hist',
      published_version: 2,
      draft_changed: false,
      next_before: null,
    });
    expect(all.versions.map((v) => [v.version, v.serving])).toEqual([
      [2, true],
      [1, false],
    ]);
    const first = VersionList.parse(
      JSON.parse((await get(prod, '/workflows/wf_t_hist/versions?limit=1')).body),
    );
    expect([first.versions.map((v) => v.version), first.next_before]).toEqual([[2], 2]);
    const second = VersionList.parse(
      JSON.parse((await get(prod, '/workflows/wf_t_hist/versions?limit=1&before=2')).body),
    );
    expect([second.versions.map((v) => v.version), second.next_before]).toEqual([[1], null]);
  });

  it('REQ-221, REQ-045: one version reads back with its secret redacted; a missing one is 404', async () => {
    await twoVersions(prod, 'wf_t_one');
    const res = await get(prod, '/workflows/wf_t_one/versions/1');
    expect(res.statusCode).toBe(200);
    const v = VersionDetail.parse(JSON.parse(res.body));
    expect(v).toMatchObject({ version: 1, serving: false });
    expect(v.definition.trigger.secret).toBe('[Redacted]');
    expect(res.body).not.toContain('whsec_');
    for (const url of ['/workflows/wf_t_one/versions/9', '/workflows/wf_nope/versions/1']) {
      const miss = await get(prod, url);
      expect(miss.statusCode, url).toBe(404);
      expect(ErrorBody.parse(JSON.parse(miss.body)).error.code).toBe('not_found');
    }
    expect((await get(prod, '/workflows/wf_t_one/versions/0')).statusCode).toBe(400);
  });

  it('REQ-221: the diff lists structural changes between versions or the draft', async () => {
    await twoVersions(prod, 'wf_t_diff');
    const res = await get(prod, '/workflows/wf_t_diff/diff?from=1&to=2');
    expect(WorkflowDiff.parse(JSON.parse(res.body))).toEqual({
      workflow_id: 'wf_t_diff',
      from: 1,
      to: 2,
      changes: [
        {
          path: ['nodes', 'say', 'params', 'message'],
          kind: 'changed',
          before: 'one',
          after: 'two',
        },
      ],
    });
    const none = WorkflowDiff.parse(
      JSON.parse((await get(prod, '/workflows/wf_t_diff/diff?from=2&to=draft')).body),
    );
    expect(none.changes).toEqual([]);
    expect((await get(prod, '/workflows/wf_t_diff/diff?from=1&to=latest')).statusCode).toBe(400);
    expect((await get(prod, '/workflows/wf_t_diff/diff?from=1&to=7')).statusCode).toBe(404);
  });

  it('REQ-221: rollback publishes the old definition as the next version through publish, and triggers run it', async () => {
    await twoVersions(prod, 'wf_t_back');
    const res = await send(prod, 'POST', '/workflows/wf_t_back/versions/1/rollback');
    expect(res.statusCode).toBe(200);
    expect(Workflow.parse(JSON.parse(res.body)).status).toBe('published');
    const list = VersionList.parse(
      JSON.parse((await get(prod, '/workflows/wf_t_back/versions')).body),
    );
    expect(list.published_version).toBe(3);
    const hooked = await prod.app.inject({
      method: 'POST',
      url: '/hooks/wf_t_back',
      headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_versions_1' },
      payload: '{}',
    });
    const runId = TriggerResponse.parse(JSON.parse(hooked.body)).run_id;
    const row = await sql<{ version: number; message: string }>`
      SELECT workflow_version AS version,
             definition_snapshot #>> '{nodes,0,params,message}' AS message
      FROM runs WHERE id = ${runId}`.execute(prod.db);
    expect(row.rows[0]).toEqual({ version: 3, message: 'one' });
    const missing = await send(prod, 'POST', '/workflows/wf_t_back/versions/42/rollback');
    expect(missing.statusCode).toBe(404);
  });

  it('REQ-221: under graded none of the version routes exist', async () => {
    await twoVersions(graded, 'wf_t_graded');
    for (const res of [
      await get(graded, '/workflows/wf_t_graded/versions'),
      await get(graded, '/workflows/wf_t_graded/versions/1'),
      await get(graded, '/workflows/wf_t_graded/diff?from=1&to=2'),
      await send(graded, 'POST', '/workflows/wf_t_graded/versions/1/rollback'),
    ]) {
      expect(res.statusCode).toBe(404);
    }
  });
});

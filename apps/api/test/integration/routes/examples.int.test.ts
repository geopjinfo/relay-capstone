import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EXAMPLE_TEMPLATES,
  ExampleList,
  ExampleLoadResponse,
  ExampleRemoveResponse,
  Workflow,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 7).toString('base64');

let full: ApiHarness;
let bare: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [full, bare, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TEMPLATES: 'true',
        RELAY_EXAMPLES: 'true',
        RELAY_AI_INPUT_GUARD: 'true',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK,
      },
    }),
    // The showcase templates that need a flag this deployment has off are not served.
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_TEMPLATES: 'true', RELAY_EXAMPLES: 'true' },
    }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([full.close(), bare.close(), graded.close()]);
});

const call = (h: ApiHarness, method: 'GET' | 'POST' | 'DELETE', url: string) =>
  h.app.inject({ method, url, headers: AUTH });

const listOf = async (h: ApiHarness) => {
  const res = await call(h, 'GET', '/examples');
  expect(res.statusCode, res.body).toBe(200);
  return ExampleList.parse(JSON.parse(res.body)).examples;
};

describe('example workflows (REQ-346)', () => {
  it('REQ-346: the graded profile has no examples routes', async () => {
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      expect((await call(graded, method, '/examples')).statusCode).toBe(404);
    }
  });

  it('REQ-346: RELAY_EXAMPLES without RELAY_TEMPLATES refuses to start', async () => {
    await expect(
      startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXAMPLES: 'true' } }),
    ).rejects.toThrow(/RELAY_EXAMPLES loads templates, so it needs RELAY_TEMPLATES/);
  });

  it('REQ-346: loads the showcase examples as tagged drafts once; a second load adds nothing', async () => {
    const res = await call(full, 'POST', '/examples');
    expect(res.statusCode, res.body).toBe(200);
    const body = ExampleLoadResponse.parse(JSON.parse(res.body));
    expect(body.loaded.map((e) => e.template_id)).toEqual([...EXAMPLE_TEMPLATES]);
    expect(body.skipped).toEqual([]);
    expect(body.unavailable).toEqual([]);
    for (const e of body.loaded) {
      expect(e.workflow_id).toBe(`example_${e.template_id}`);
      // A webhook example gets its own secret, shown this once.
      expect(e.webhook_secret?.length).toBeGreaterThanOrEqual(16);
      const wf = await call(full, 'GET', `/workflows/${e.workflow_id}`);
      expect(Workflow.parse(JSON.parse(wf.body)).status).toBe('draft');
    }
    expect((await listOf(full)).map((e) => [e.workflow_id, e.template_id, e.status])).toEqual(
      EXAMPLE_TEMPLATES.map((t) => [`example_${t}`, t, 'draft']),
    );

    const again = ExampleLoadResponse.parse(
      JSON.parse((await call(full, 'POST', '/examples')).body),
    );
    expect(again).toEqual({ loaded: [], skipped: [...EXAMPLE_TEMPLATES], unavailable: [] });
    expect(await listOf(full)).toHaveLength(EXAMPLE_TEMPLATES.length);
  });

  it('REQ-346: one call removes the untouched examples and keeps an edited one with its reason', async () => {
    const edited = `example_${EXAMPLE_TEMPLATES[0]}`;
    const got = Workflow.parse(JSON.parse((await call(full, 'GET', `/workflows/${edited}`)).body));
    const put = await full.app.inject({
      method: 'PUT',
      url: `/workflows/${edited}`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...got.definition, name: 'My refund flow' }),
    });
    expect(put.statusCode, put.body).toBe(200);

    const res = await call(full, 'DELETE', '/examples');
    expect(res.statusCode, res.body).toBe(200);
    const body = ExampleRemoveResponse.parse(JSON.parse(res.body));
    expect(body.removed).toEqual(EXAMPLE_TEMPLATES.slice(1).map((t) => `example_${t}`));
    expect(body.kept).toEqual([{ workflow_id: edited, reason: 'edited' }]);
    for (const id of body.removed) {
      expect((await call(full, 'GET', `/workflows/${id}`)).statusCode).toBe(404);
    }
    expect((await listOf(full)).map((e) => e.workflow_id)).toEqual([edited]);
    const audited = await full.db
      .selectFrom('audit_events')
      .select('target_id')
      .where('action', '=', 'deleted')
      .where('area', '=', 'workflows')
      .execute();
    expect(audited.map((a) => a.target_id).sort()).toEqual([...body.removed].sort());
  });

  it('REQ-346: a template this deployment does not serve is reported unavailable, not loaded', async () => {
    const res = await call(bare, 'POST', '/examples');
    expect(res.statusCode, res.body).toBe(200);
    const body = ExampleLoadResponse.parse(JSON.parse(res.body));
    expect(body.loaded.map((e) => e.template_id)).toEqual(['wf_refund_once']);
    expect(body.unavailable).toEqual(['wf_triage_guarded', 'wf_incident_rollback']);
  });
});

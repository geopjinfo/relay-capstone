import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  TemplatePreview,
  Workflow,
  WorkspaceTemplate,
  WorkspaceTemplateList,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const HOOK_SECRET = `whsec-${'q'.repeat(24)}`;
const TOKEN = 'Bearer tok_live_9f8e7d6c5b4a';

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TEMPLATES: 'true',
        RELAY_WORKSPACE_TEMPLATES: 'true',
      },
    }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const call = (
  h: ApiHarness,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

function def(id: string, auth: unknown = TOKEN): Record<string, unknown> {
  return {
    id,
    name: `Gold customers ${id}`,
    trigger: { type: 'webhook', secret: HOOK_SECRET },
    entry: 'gate',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'gate',
        type: 'condition',
        params: { left: '{{trigger.body.tier}}', op: 'equals', right: 'gold' },
        on_true: 'push',
        on_false: 'say',
      },
      {
        id: 'push',
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'https://bob:pw9x@crm.example.test/gold?api_key=k_live_77&ref=x',
          headers: {
            Authorization: auth,
            'X-Shop-Token': 'shp_abc123',
            'Content-Type': 'application/json',
          },
          body: { email: '{{trigger.body.email}}' },
        },
        next: null,
      },
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi {{trigger.body.name}}' },
        next: null,
      },
    ],
  };
}

const REAL = {
  tier: 'gold',
  email: 'jane.doe@acme.io',
  name: 'Jane Doe',
  order_id: 'ord_9931',
  amount: 42,
  // A sample can repeat a secret the definition holds; it must not survive either.
  echo: HOOK_SECRET,
};

async function workflowWithSample(id: string): Promise<void> {
  expect((await call(prod, 'POST', '/workflows', def(id))).statusCode).toBe(201);
  const s = await call(prod, 'POST', `/workflows/${id}/samples`, {
    name: "Jane's big order",
    data: REAL,
  });
  expect(s.statusCode, s.body).toBe(201);
}

const preview = async (id: string, templateId: string) => {
  const res = await call(prod, 'POST', `/workflows/${id}/template-preview`, {
    template_id: templateId,
  });
  expect(res.statusCode, res.body).toBe(200);
  return { body: res.body, preview: TemplatePreview.parse(JSON.parse(res.body)) };
};

describe('workspace templates (REQ-345)', () => {
  it('REQ-345: the graded profile has none of the routes, and the flag needs RELAY_TEMPLATES', async () => {
    expect((await call(graded, 'GET', '/workspace-templates')).statusCode).toBe(404);
    expect(
      (await call(graded, 'POST', '/workflows/x/template-preview', { template_id: 'x' }))
        .statusCode,
    ).toBe(404);
    await expect(
      startApi({ env: { RELAY_PROFILE: 'production', RELAY_WORKSPACE_TEMPLATES: 'true' } }),
    ).rejects.toThrow(/needs RELAY_TEMPLATES/);
  }, 20_000);

  it('REQ-345: the preview strips secrets and anonymises samples, lists each change and saves nothing', async () => {
    await workflowWithSample('wf_tpl_strip');
    const { body, preview: p } = await preview('wf_tpl_strip', 'gold_flow');
    // Nothing of the secrets or the sample's data is in the answer, the sample's name included.
    for (const original of [
      HOOK_SECRET,
      TOKEN,
      'shp_abc123',
      'k_live_77',
      'pw9x',
      'jane.doe@acme.io',
      'Jane Doe',
      'ord_9931',
      'Jane',
    ]) {
      expect(body).not.toContain(original);
    }
    expect(p.manifest.definition.trigger.secret).toBe('[Redacted]');
    // Past the read path's credential headers: any header or query parameter named like one.
    expect(p.manifest.definition.nodes[1]?.params).toMatchObject({
      url: 'https://[Redacted]@crm.example.test/gold?api_key=[Redacted]&ref=x',
      headers: {
        Authorization: '[Redacted]',
        'X-Shop-Token': '[Redacted]',
        'Content-Type': 'application/json',
      },
    });
    expect(p.manifest.fields.map((f) => f.pointer).sort()).toEqual([
      '/nodes/1/params/headers/Authorization',
      '/nodes/1/params/headers/X-Shop-Token',
      '/nodes/1/params/url',
      '/trigger/secret',
    ]);
    const [sample] = p.manifest.samples;
    // The definition's own literal (gold) and the number stay, so the sample takes the same branch.
    const anon = sample?.fixtures.trigger?.body;
    // Placeholders are numbered in the stored key order, so only their shapes are pinned.
    expect(Object.keys(anon ?? {}).sort()).toEqual([
      'amount',
      'echo',
      'email',
      'name',
      'order_id',
      'tier',
    ]);
    expect(anon).toMatchObject({ tier: 'gold', amount: 42 });
    expect(String(anon?.['email'])).toMatch(/^user\d@example\.com$/);
    expect(String(anon?.['name'])).toMatch(/^text \d$/);
    expect(String(anon?.['order_id'])).toMatch(/^text \d$/);
    expect(anon?.['name']).not.toBe(anon?.['order_id']);
    expect(sample).toMatchObject({
      name: 'Sample 1',
      expected_status: 'succeeded',
      sends: ['push'],
    });
    expect(p.changes).toEqual(
      expect.arrayContaining([
        { kind: 'secret_stripped', sample: null, pointer: '/trigger/secret' },
        {
          kind: 'secret_stripped',
          sample: null,
          pointer: '/nodes/1/params/headers/Authorization',
        },
        { kind: 'sample_anonymised', sample: 'Sample 1', pointer: '/trigger/body/email' },
      ]),
    );
    expect(p.changes).toHaveLength(8);
    expect(p.left_out).toEqual([]);
    const listed = WorkspaceTemplateList.parse(
      JSON.parse((await call(prod, 'GET', '/workspace-templates')).body),
    );
    expect(listed.templates.map((t) => t.id)).not.toContain('gold_flow');
  }, 20_000);

  it('REQ-345: a $secret reference is a name, so the template keeps it and asks for no value', async () => {
    const made = await call(
      prod,
      'POST',
      '/workflows',
      def('wf_tpl_ref', { $secret: 'CRM_TOKEN' }),
    );
    expect(made.statusCode, made.body).toBe(201);
    const s = await call(prod, 'POST', '/workflows/wf_tpl_ref/samples', { name: 's', data: REAL });
    expect(s.statusCode, s.body).toBe(201);
    const { preview: p } = await preview('wf_tpl_ref', 'gold_ref');
    expect(p.manifest.definition.nodes[1]?.params?.['headers']).toMatchObject({
      Authorization: { $secret: 'CRM_TOKEN' },
    });
    expect(p.manifest.fields.map((f) => f.pointer)).not.toContain(
      '/nodes/1/params/headers/Authorization',
    );
    expect(p.manifest.requires).toContain('RELAY_SECRETS');
  }, 20_000);

  it('REQ-345: saving needs the confirmed preview hash, and stores exactly that manifest', async () => {
    await workflowWithSample('wf_tpl_save');
    const { preview: p } = await preview('wf_tpl_save', 'gold_save');

    const wrong = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: 'wf_tpl_save',
      template_id: 'gold_save',
      preview_sha256: '0'.repeat(64),
    });
    expect(wrong.statusCode, wrong.body).toBe(409);
    expect(errorCode(wrong.body)).toBe('template_preview_stale');

    const saved = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: 'wf_tpl_save',
      template_id: 'gold_save',
      preview_sha256: p.preview_sha256,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const got = WorkspaceTemplate.parse(
      JSON.parse((await call(prod, 'GET', '/workspace-templates/gold_save')).body),
    );
    expect(got.manifest).toEqual(p.manifest);
    expect(got).toMatchObject({ source_workflow_id: 'wf_tpl_save', created_by: 'demo-token' });
    const audit = await prod.db
      .selectFrom('audit_events')
      .select(['summary'])
      .where('action', '=', 'template_saved')
      .where('target_id', '=', 'gold_save')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(audit.summary)).not.toContain('jane');

    const again = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: 'wf_tpl_save',
      template_id: 'gold_save',
      preview_sha256: p.preview_sha256,
    });
    expect(errorCode(again.body)).toBe('template_exists');
    const builtIn = await preview('wf_tpl_save', 'wf_refund_once');
    const clash = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: 'wf_tpl_save',
      template_id: 'wf_refund_once',
      preview_sha256: builtIn.preview.preview_sha256,
    });
    expect(errorCode(clash.body)).toBe('template_exists');
  }, 20_000);

  it('REQ-345: an edit after the preview makes the save stale', async () => {
    await workflowWithSample('wf_tpl_stale');
    const { preview: p } = await preview('wf_tpl_stale', 'gold_stale');
    const wf = Workflow.parse(
      JSON.parse((await call(prod, 'GET', '/workflows/wf_tpl_stale')).body),
    );
    const put = await call(prod, 'PUT', '/workflows/wf_tpl_stale', {
      ...wf.definition,
      name: 'Renamed after the preview',
    });
    expect(put.statusCode, put.body).toBe(200);
    const res = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: 'wf_tpl_stale',
      template_id: 'gold_stale',
      preview_sha256: p.preview_sha256,
    });
    expect(res.statusCode).toBe(409);
    expect(errorCode(res.body)).toBe('template_preview_stale');
  }, 20_000);

  it('REQ-345: a workflow with no trigger sample has nothing to show and is refused', async () => {
    expect((await call(prod, 'POST', '/workflows', def('wf_tpl_bare'))).statusCode).toBe(201);
    const res = await call(prod, 'POST', '/workflows/wf_tpl_bare/template-preview', {
      template_id: 'bare',
    });
    expect(res.statusCode).toBe(409);
    expect(errorCode(res.body)).toBe('template_needs_sample');
  }, 20_000);

  it('REQ-345: a workspace keeps at most 100 templates, and deleting one frees a place', async () => {
    await workflowWithSample('wf_tpl_cap');
    const { preview: p } = await preview('wf_tpl_cap', 'gold_cap');
    const existing = WorkspaceTemplateList.parse(
      JSON.parse((await call(prod, 'GET', '/workspace-templates')).body),
    ).templates.length;
    await prod.db
      .insertInto('workspace_templates')
      .values(
        Array.from({ length: 100 - existing }, (_, i) => ({
          workspace_id: 'ws_default',
          id: `filler_${String(i)}`,
          name: 'Filler',
          manifest: JSON.stringify(p.manifest),
          manifest_sha256: p.preview_sha256,
          source_workflow_id: 'wf_tpl_cap',
          created_by: 'demo-token',
        })),
      )
      .execute();
    const save = () =>
      call(prod, 'POST', '/workspace-templates', {
        workflow_id: 'wf_tpl_cap',
        template_id: 'gold_cap',
        preview_sha256: p.preview_sha256,
      });
    const full = await save();
    expect(errorCode(full.body)).toBe('template_limit_reached');
    expect((await call(prod, 'DELETE', '/workspace-templates/filler_0')).statusCode).toBe(204);
    expect((await call(prod, 'DELETE', '/workspace-templates/filler_0')).statusCode).toBe(404);
    expect((await save()).statusCode).toBe(201);
  }, 20_000);
});

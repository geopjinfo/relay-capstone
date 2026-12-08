import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ORG_ID } from '@relay/db';
import {
  ErrorBody,
  REDACTED,
  TemplateDetail,
  TemplateInstantiateResponse,
  TemplateList,
  TemplatePreview,
  Workflow,
  WorkspaceTemplate,
  WorkspaceTemplateList,
} from '@relay/contract';
import { z } from 'zod';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const SimEvent = z.looseObject({ type: z.string(), status: z.string().optional() });

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const HOOK_SECRET = `whsec-${'q'.repeat(24)}`;
const TOKEN = 'Bearer tok_live_9f8e7d6c5b4a';

let prod: ApiHarness;
let graded: ApiHarness;
let galleryOnly: ApiHarness;
beforeAll(async () => {
  [prod, graded, galleryOnly] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TEMPLATES: 'true',
        RELAY_WORKSPACE_TEMPLATES: 'true',
      },
    }),
    startApi(),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_TEMPLATES: 'true' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close(), galleryOnly.close()]);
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
    // Leave room for the gallery tests below, which share this workspace.
    await prod.db.deleteFrom('workspace_templates').where('id', 'like', 'filler_%').execute();
  }, 20_000);
});

describe('workspace templates in the gallery (REQ-345 part two)', () => {
  const saveAs = async (workflowId: string, templateId: string) => {
    await workflowWithSample(workflowId);
    const { preview: p } = await preview(workflowId, templateId);
    const res = await call(prod, 'POST', '/workspace-templates', {
      workflow_id: workflowId,
      template_id: templateId,
      preview_sha256: p.preview_sha256,
    });
    expect(res.statusCode, res.body).toBe(201);
    return p.manifest;
  };
  const gallery = async (h: ApiHarness, query = '') => {
    const res = await call(h, 'GET', `/templates${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return TemplateList.parse(JSON.parse(res.body)).templates;
  };

  it("REQ-345: a saved template is listed after the checked-in ones, read and drawn, and another workspace's is not", async () => {
    await saveAs('wf_tpl_gallery', 'gold_gallery');
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_tpl_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    const mine = await prod.tdb.pool.query(
      `SELECT manifest, manifest_sha256 FROM workspace_templates WHERE id = 'gold_gallery'`,
    );
    const row = z
      .object({ manifest: z.record(z.string(), z.unknown()), manifest_sha256: z.string() })
      .parse(mine.rows[0]);
    await prod.tdb.pool.query(
      `INSERT INTO workspace_templates
         (workspace_id, id, name, manifest, manifest_sha256, source_workflow_id)
       VALUES ('ws_tpl_other', 'theirs_only', 'Theirs', $1, $2, 'wf_x')`,
      [JSON.stringify({ ...row.manifest, id: 'theirs_only' }), row.manifest_sha256],
    );

    const all = await gallery(prod);
    const ids = all.map((t) => t.id);
    const at = ids.indexOf('gold_gallery');
    expect(at).toBeGreaterThan(-1);
    // Every checked-in template (no source) comes before every saved one, each group in id order.
    const firstSaved = all.findIndex((t) => t.source === 'workspace');
    expect(firstSaved).toBeGreaterThan(0);
    expect(all.slice(0, firstSaved).every((t) => t.source === undefined)).toBe(true);
    expect(all.slice(firstSaved).every((t) => t.source === 'workspace')).toBe(true);
    const savedIds = ids.slice(firstSaved);
    expect(savedIds).toEqual([...savedIds].sort());
    const shippedIds = ids.slice(0, firstSaved);
    expect(shippedIds).toEqual([...shippedIds].sort());
    expect(all[at]).toMatchObject({ source: 'workspace', name: 'Gold customers wf_tpl_gallery' });
    expect(ids).not.toContain('theirs_only');
    expect((await gallery(prod, '?q=gold%20customers%20wf_tpl_gallery')).map((t) => t.id)).toEqual([
      'gold_gallery',
    ]);
    // trigger and uses filter the saved set as they filter the checked-in one.
    const idsFor = async (query: string) => (await gallery(prod, query)).map((t) => t.id);
    expect(await idsFor('?trigger=webhook')).toContain('gold_gallery');
    expect(await idsFor('?trigger=manual')).not.toContain('gold_gallery');
    expect(await idsFor('?uses=http_request')).toContain('gold_gallery');
    expect(await idsFor('?uses=ai')).not.toContain('gold_gallery');

    const detail = TemplateDetail.parse(
      JSON.parse((await call(prod, 'GET', '/templates/gold_gallery')).body),
    );
    expect(detail.source).toBe('workspace');
    expect(JSON.stringify(detail.definition)).not.toContain('k_live_77');
    const svg = await call(prod, 'GET', '/templates/gold_gallery/thumbnail');
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toContain('image/svg+xml');
    expect(svg.body).toContain('<title>Gold customers wf_tpl_gallery</title>');
    expect((await call(prod, 'GET', '/templates/theirs_only')).statusCode).toBe(404);

    // None of the workflow's secrets or the sample's real values leave through the gallery.
    const exits = [
      (await call(prod, 'GET', '/templates')).body,
      (await call(prod, 'GET', '/templates/gold_gallery')).body,
      svg.body,
    ];
    for (const leaked of [
      'k_live_77',
      'pw9x',
      'shp_abc123',
      'tok_live_9f8e7d6c5b4a',
      HOOK_SECRET,
      'jane.doe@acme.io',
      'Jane Doe',
      'ord_9931',
    ]) {
      for (const body of exits) expect(body, leaked).not.toContain(leaked);
    }
  }, 20_000);

  it('REQ-345: a saved sample simulates through the template route', async () => {
    const manifest = await saveAs('wf_tpl_sim', 'gold_sim');
    const sample = manifest.samples[0]?.name ?? '';
    const res = await call(prod, 'POST', '/templates/gold_sim/simulate', { sample });
    expect(res.statusCode, res.body).toBe(200);
    const events = res.body
      .trim()
      .split('\n')
      .map((l) => SimEvent.parse(JSON.parse(l)));
    expect(events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
    const unknown = await call(prod, 'POST', '/templates/gold_sim/simulate', { sample: 'nope' });
    expect(unknown.statusCode).toBe(404);
  }, 20_000);

  it('REQ-345: instantiate asks for every masked value, a partly masked url included, and takes the whole new string', async () => {
    await saveAs('wf_tpl_use', 'gold_use');
    const use = (values: Record<string, unknown>) =>
      call(prod, 'POST', '/templates/gold_use/instantiate', { id: 'wf_from_gold', values });
    const bare = await use({});
    expect(bare.statusCode).toBe(400);
    const missing = ErrorBody.parse(JSON.parse(bare.body)).error.details?.map((d) => d.path);
    expect(missing).toEqual([
      'body.values./nodes/1/params/headers/Authorization',
      'body.values./nodes/1/params/headers/X-Shop-Token',
      'body.values./nodes/1/params/url',
    ]);
    const filled = {
      '/nodes/1/params/headers/Authorization': 'Bearer tok_new_1234',
      '/nodes/1/params/headers/X-Shop-Token': 'shp_new_5678',
    };
    // Sending the url back with the marker still in it is the same as not sending it.
    const half = await use({
      ...filled,
      '/nodes/1/params/url': `https://crm.example.test/gold?api_key=${REDACTED}&ref=x`,
    });
    expect(half.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(half.body)).error.details?.map((d) => d.path)).toEqual([
      'body.values./nodes/1/params/url',
    ]);
    const url = 'https://crm.example.test/gold?api_key=k_new_99&ref=x';
    const made = await use({ ...filled, '/nodes/1/params/url': url });
    expect(made.statusCode, made.body).toBe(201);
    const out = TemplateInstantiateResponse.parse(JSON.parse(made.body));
    expect(out.workflow.id).toBe('wf_from_gold');
    expect(out.workflow.status).toBe('draft');
    // A fresh webhook secret, shown once, since the saved template held only the marker.
    expect(out.webhook_secret).not.toBeNull();
    const stored = await prod.db
      .selectFrom('workflows')
      .select('definition')
      .where('id', '=', 'wf_from_gold')
      .executeTakeFirstOrThrow();
    const text = JSON.stringify(stored.definition);
    expect(text).toContain(url);
    expect(text).not.toContain(REDACTED);
  }, 20_000);

  it('REQ-345: a checked-in id wins over a saved copy, and without the flag the gallery is the checked-in set', async () => {
    const manifest = await saveAs('wf_tpl_shadow', 'gold_shadow');
    // As if a later deploy shipped a template under an id this workspace had already saved.
    await prod.tdb.pool.query(
      `INSERT INTO workspace_templates
         (workspace_id, id, name, manifest, manifest_sha256, source_workflow_id)
       VALUES ('ws_default', 'wf_refund_once', 'Shadow', $1, $2, 'wf_tpl_shadow')`,
      [JSON.stringify({ ...manifest, id: 'wf_refund_once' }), '0'.repeat(64)],
    );
    const listed = (await gallery(prod)).filter((t) => t.id === 'wf_refund_once');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.source).toBeUndefined();
    const read = TemplateDetail.parse(
      JSON.parse((await call(prod, 'GET', '/templates/wf_refund_once')).body),
    );
    expect(read.source).toBeUndefined();

    await galleryOnly.tdb.pool.query(
      `INSERT INTO workspace_templates
         (workspace_id, id, name, manifest, manifest_sha256, source_workflow_id)
       VALUES ('ws_default', 'gold_hidden', 'Hidden', $1, $2, 'wf_x')`,
      [JSON.stringify({ ...manifest, id: 'gold_hidden' }), '0'.repeat(64)],
    );
    const shipped = await gallery(galleryOnly);
    expect(shipped.length).toBeGreaterThan(0);
    expect(shipped.every((t) => t.source === undefined)).toBe(true);
    expect((await call(galleryOnly, 'GET', '/templates/gold_hidden')).statusCode).toBe(404);
  }, 20_000);
});

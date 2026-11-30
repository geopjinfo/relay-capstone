import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiscoveryPage, ErrorBody, WorkflowPage, type DiscoveredWorkflow } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let live: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [live, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LIVE_EDIT: 'true' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([live.close(), graded.close()]);
});

const send = (h: ApiHarness, method: 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

const usage = {
  when_to_use: 'A refund request that names an order.',
  input_schema: {
    type: 'object',
    required: ['order_id'],
    properties: { order_id: { type: 'string' } },
  },
};

function refundFlow(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    description: 'Refunds an order after a person approves.',
    usage,
    trigger: { type: 'webhook', secret: 'shh-discovery-secret' },
    entry: 'gate',
    limits: { max_steps: 10 },
    nodes: [
      { id: 'gate', type: 'approval', params: { message: 'Refund?' }, next: 'refund' },
      {
        id: 'refund',
        type: 'order_action',
        params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
        next: 'tell',
      },
      {
        id: 'tell',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'done' },
        next: null,
      },
    ],
  };
}

async function discoverAll(h: ApiHarness, limit: number): Promise<DiscoveredWorkflow[]> {
  const out: DiscoveredWorkflow[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i += 1) {
    const q: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const res = await get(h, `/catalog/workflows?limit=${String(limit)}${q}`);
    expect(res.statusCode).toBe(200);
    const page = DiscoveryPage.parse(JSON.parse(res.body));
    out.push(...page.workflows);
    if (page.next_cursor === null) return out;
    cursor = page.next_cursor;
  }
  throw new Error('discovery paging did not end');
}

describe('workflow discovery (REQ-621)', () => {
  beforeAll(async () => {
    expect(
      (await send(live, 'POST', '/workflows', refundFlow('wf_disc_refund', 'Refund v1')))
        .statusCode,
    ).toBe(201);
    expect((await send(live, 'POST', '/workflows/wf_disc_refund/publish')).statusCode).toBe(200);
    // Live edit: a newer draft that must not show until it is published.
    expect(
      (
        await send(
          live,
          'PUT',
          '/workflows/wf_disc_refund',
          refundFlow('wf_disc_refund', 'Refund draft'),
        )
      ).statusCode,
    ).toBe(200);
    const draft = { ...refundFlow('wf_disc_draft', 'Never published') };
    expect((await send(live, 'POST', '/workflows', draft)).statusCode).toBe(201);
  });

  it('REQ-621: lists a published workflow from its serving version with usage and derived facts', async () => {
    const all = await discoverAll(live, 50);
    const refund = all.find((w) => w.id === 'wf_disc_refund');
    expect(refund).toEqual({
      id: 'wf_disc_refund',
      name: 'Refund v1',
      description: 'Refunds an order after a person approves.',
      version: 1,
      trigger: { type: 'webhook', path: '/hooks/wf_disc_refund' },
      usage,
      needs_approval: true,
      side_effects: ['notify', 'order_action'],
      ai_steps: 0,
    });
  });

  it('REQ-621: leaves drafts out and never carries a secret or the node list', async () => {
    const res = await get(live, '/catalog/workflows?limit=200');
    expect(res.body).not.toContain('shh-discovery-secret');
    expect(res.body).not.toContain('"nodes"');
    const ids = DiscoveryPage.parse(JSON.parse(res.body)).workflows.map((w) => w.id);
    expect(ids).not.toContain('wf_disc_draft');
  });

  it('REQ-621: a workflow without a usage block shows usage null and its manual trigger path', async () => {
    const plain = {
      ...refundFlow('wf_disc_plain', 'Plain'),
      usage: undefined,
      trigger: { type: 'manual' },
    };
    expect((await send(live, 'POST', '/workflows', plain)).statusCode).toBe(201);
    expect((await send(live, 'POST', '/workflows/wf_disc_plain/publish')).statusCode).toBe(200);
    const found = (await discoverAll(live, 50)).find((w) => w.id === 'wf_disc_plain');
    expect(found?.usage).toBeNull();
    expect(found?.trigger).toEqual({ type: 'manual', path: '/workflows/wf_disc_plain/trigger' });
  });

  it('REQ-621: pages of one visit every published workflow once, in list order', async () => {
    const one = await discoverAll(live, 1);
    const all = await discoverAll(live, 200);
    expect(one.map((w) => w.id)).toEqual(all.map((w) => w.id));
    expect(new Set(one.map((w) => w.id)).size).toBe(one.length);
  });

  it('REQ-621: a cursor this api did not issue is a 400', async () => {
    const res = await get(live, '/catalog/workflows?cursor=not-a-cursor');
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
  });

  it('REQ-621: needs a credential, and under graded the route does not exist', async () => {
    expect((await live.app.inject({ method: 'GET', url: '/catalog/workflows' })).statusCode).toBe(
      401,
    );
    expect((await get(graded, '/catalog/workflows')).statusCode).toBe(404);
  });

  it('REQ-621: the order is GET /workflows newest first with drafts left out', async () => {
    const res = await get(live, '/workflows?limit=200');
    const listed = WorkflowPage.parse(JSON.parse(res.body))
      .workflows.filter((w) => w.status === 'published')
      .map((w) => w.id);
    expect((await discoverAll(live, 2)).map((w) => w.id)).toEqual(listed);
  });

  it('REQ-621: limit is 1 to 200, and a GET /workflows cursor is refused here', async () => {
    for (const limit of ['0', '201', 'x']) {
      expect((await get(live, `/catalog/workflows?limit=${limit}`)).statusCode, limit).toBe(400);
    }
    const wfPage = WorkflowPage.parse(JSON.parse((await get(live, '/workflows?limit=1')).body));
    expect(wfPage.next_cursor).not.toBeNull();
    const cross = await get(
      live,
      `/catalog/workflows?cursor=${encodeURIComponent(wfPage.next_cursor ?? '')}`,
    );
    expect(cross.statusCode).toBe(400);
  });

  it('REQ-621: an API key needs workflows:read', async () => {
    const repo = createApiKeyRepository(live.db, DEFAULT_SCOPE);
    const keyWith = async (id: string, scopes: string[]) => {
      const minted = mintApiKey('test');
      await repo.create({
        id,
        name: 'discovery',
        prefix: minted.prefix,
        secretSha256: minted.secretSha256,
        scopes,
        createdByUserId: null,
        expiresAt: null,
      });
      return { authorization: `Bearer ${minted.key}` };
    };
    const reader = await keyWith('key_disc00001', ['workflows:read']);
    const runner = await keyWith('key_disc00002', ['runs:read']);
    const as = (headers: Record<string, string>) =>
      live.app.inject({ method: 'GET', url: '/catalog/workflows', headers });
    expect((await as(reader)).statusCode).toBe(200);
    expect((await as(runner)).statusCode).toBe(403);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuilderView, ErrorBody, Workflow, WorkflowUiResponse } from '@relay/contract';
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

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Builder ${id}`,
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

const layout = (extra: Record<string, unknown> = {}) => ({
  schema: 1,
  nodes: { say: { x: 10, y: 20, label: 'Tell the team' } },
  notes: [],
  groups: [],
  ...extra,
});

async function create(h: ApiHarness, id: string): Promise<void> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: JSON_HEADERS,
    payload: JSON.stringify(def(id)),
  });
  expect(res.statusCode).toBe(201);
}

const read = (h: ApiHarness, id: string) =>
  h.app.inject({ method: 'GET', url: `/workflows/${id}/builder`, headers: AUTH });

const save = (h: ApiHarness, id: string, ui: unknown, ifMatch?: string) =>
  h.app.inject({
    method: 'PUT',
    url: `/workflows/${id}/builder/ui`,
    headers: { ...JSON_HEADERS, ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }) },
    payload: JSON.stringify({ ui }),
  });

const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

describe('builder sidecar routes', () => {
  it('REQ-313: a workflow opens in the builder with an empty layout at revision 0', async () => {
    await create(prod, 'wf_b_open');
    const res = await read(prod, 'wf_b_open');
    expect(res.statusCode).toBe(200);
    const view = BuilderView.parse(JSON.parse(res.body));
    expect(view).toMatchObject({
      revision: 0,
      updated_at: null,
      ui: { schema: 1, nodes: {}, notes: [], groups: [] },
    });
    expect(view.workflow.id).toBe('wf_b_open');
  });

  it('REQ-313: each save takes the current revision and returns the next; a stale one is 409', async () => {
    await create(prod, 'wf_b_rev');
    const first = await save(prod, 'wf_b_rev', layout(), '0');
    expect(first.statusCode).toBe(200);
    expect(WorkflowUiResponse.parse(JSON.parse(first.body)).revision).toBe(1);
    // A quoted ETag names the same revision.
    const second = await save(
      prod,
      'wf_b_rev',
      layout({ viewport: { x: 0, y: 0, zoom: 2 } }),
      '"1"',
    );
    expect(second.statusCode).toBe(200);
    expect(WorkflowUiResponse.parse(JSON.parse(second.body)).revision).toBe(2);

    const stale = await save(prod, 'wf_b_rev', layout(), '1');
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('revision_conflict');

    const now = BuilderView.parse(JSON.parse((await read(prod, 'wf_b_rev')).body));
    expect(now.revision).toBe(2);
    expect(now.ui.viewport).toEqual({ x: 0, y: 0, zoom: 2 });
    expect(now.ui.nodes['say']).toEqual({ x: 10, y: 20, label: 'Tell the team' });
    expect(now.updated_at).not.toBeNull();
  });

  it('REQ-313: two first saves at once: one lands, the other is a conflict', async () => {
    await create(prod, 'wf_b_race');
    const results = await Promise.all([
      save(prod, 'wf_b_race', layout(), '0'),
      save(prod, 'wf_b_race', layout(), '0'),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    // And two later saves of one revision go through the UPDATE's compare-and-set.
    const later = await Promise.all([
      save(prod, 'wf_b_race', layout({ viewport: { x: 1, y: 1, zoom: 1 } }), '1'),
      save(prod, 'wf_b_race', layout({ viewport: { x: 2, y: 2, zoom: 1 } }), '1'),
    ]);
    expect(later.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const now = BuilderView.parse(JSON.parse((await read(prod, 'wf_b_race')).body));
    expect(now.revision).toBe(2);
  });

  it('REQ-313: a save needs If-Match and a layout the contract accepts', async () => {
    await create(prod, 'wf_b_bad');
    const refused = [
      await save(prod, 'wf_b_bad', layout()),
      await save(prod, 'wf_b_bad', layout(), 'W/"1"'),
      await save(prod, 'wf_b_bad', layout(), '-1'),
      await save(prod, 'wf_b_bad', layout({ style: 'x' }), '0'),
      await save(prod, 'wf_b_bad', { ...layout(), schema: 2 }, '0'),
    ];
    for (const res of refused) {
      expect(res.statusCode).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    }
    expect(BuilderView.parse(JSON.parse((await read(prod, 'wf_b_bad')).body)).revision).toBe(0);
  });

  it('REQ-328: a step\'s "AI drafted" fingerprint is stored and read back; anything but 16 hex digits is refused', async () => {
    await create(prod, 'wf_b_drafted');
    for (const bad of ['ABCDEF0123456789', '0123', 'not-a-fingerprint!', 7]) {
      const res = await save(
        prod,
        'wf_b_drafted',
        layout({ nodes: { say: { x: 0, y: 0, drafted: bad } } }),
        '0',
      );
      expect(res.statusCode).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    }
    const ui = layout({ nodes: { say: { x: 0, y: 0, drafted: '0123456789abcdef' } } });
    expect((await save(prod, 'wf_b_drafted', ui, '0')).statusCode).toBe(200);
    const view = BuilderView.parse(JSON.parse((await read(prod, 'wf_b_drafted')).body));
    expect(view.ui.nodes['say']?.drafted).toBe('0123456789abcdef');
  });

  it('REQ-313: a layout too big to save is refused by its schema before the body limit', async () => {
    await create(prod, 'wf_b_big');
    const heavy = (count: number) =>
      layout({
        nodes: Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `n${String(i)}`,
            { x: 0, y: 0, composer: { instructions: 'x'.repeat(8000) } },
          ]),
        ),
      });
    // About 470 KiB: inside the 512 KiB body limit, over the 448 KiB layout cap.
    const overCap = await save(prod, 'wf_b_big', heavy(60), '0');
    expect(overCap.statusCode).toBe(400);
    expect(errorCode(overCap.body)).toBe('invalid_request');
    // About 550 KiB: the route's body limit answers first.
    const overLimit = await save(prod, 'wf_b_big', heavy(70), '0');
    expect(overLimit.statusCode).toBe(413);
    expect((await save(prod, 'wf_b_big', heavy(50), '0')).statusCode).toBe(200);
  });

  it('REQ-313: layout for a node the definition no longer has is left out on read and save', async () => {
    await create(prod, 'wf_b_gone');
    const ui = layout({
      nodes: { say: { x: 1, y: 2 }, removed: { x: 3, y: 4 } },
      notes: [
        { id: 'n1', x: 0, y: 0, w: 100, h: 50, text: 'about removed', attached_to: 'removed' },
        { id: 'n2', x: 0, y: 0, w: 100, h: 50, text: 'about say', attached_to: 'say' },
      ],
    });
    const saved = await save(prod, 'wf_b_gone', ui, '0');
    expect(saved.statusCode).toBe(200);
    expect(Object.keys(WorkflowUiResponse.parse(JSON.parse(saved.body)).ui.nodes)).toEqual(['say']);
    const view = BuilderView.parse(JSON.parse((await read(prod, 'wf_b_gone')).body));
    expect(Object.keys(view.ui.nodes)).toEqual(['say']);
    expect(view.ui.notes).toEqual([
      { id: 'n1', x: 0, y: 0, w: 100, h: 50, text: 'about removed' },
      { id: 'n2', x: 0, y: 0, w: 100, h: 50, text: 'about say', attached_to: 'say' },
    ]);
  });

  it('REQ-313: a save never touches the definition, and a definition never carries layout', async () => {
    await create(prod, 'wf_b_def');
    const before = await prod.app.inject({
      method: 'GET',
      url: '/workflows/wf_b_def',
      headers: AUTH,
    });
    expect((await save(prod, 'wf_b_def', layout(), '0')).statusCode).toBe(200);
    const after = await prod.app.inject({
      method: 'GET',
      url: '/workflows/wf_b_def',
      headers: AUTH,
    });
    expect(Workflow.parse(JSON.parse(after.body))).toEqual(Workflow.parse(JSON.parse(before.body)));

    const withUi = await prod.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...def('wf_b_def_ui'), ui: layout() }),
    });
    expect(withUi.statusCode).toBe(400);
  });

  it('REQ-313: an unknown workflow is 404 on both routes', async () => {
    expect((await read(prod, 'wf_b_none')).statusCode).toBe(404);
    expect((await save(prod, 'wf_b_none', layout(), '0')).statusCode).toBe(404);
  });

  it('REQ-313: the graded profile has no builder routes', async () => {
    await create(graded, 'wf_b_graded');
    expect((await read(graded, 'wf_b_graded')).statusCode).toBe(404);
    expect((await save(graded, 'wf_b_graded', layout(), '0')).statusCode).toBe(404);
  });
});

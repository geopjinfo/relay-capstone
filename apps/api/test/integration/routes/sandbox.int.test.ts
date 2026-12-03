import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, JsonObject, SimulationEvent } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, seedsJson, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
let prodHeaders: Record<string, string>;

async function keyHeaders(id: string, scopes: string[]): Promise<Record<string, string>> {
  const minted = mintApiKey('test');
  await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
    id,
    name: 'simulator test',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return { 'content-type': 'application/json', authorization: `Bearer ${minted.key}` };
}

beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'true' } }),
    startApi(),
  ]);
  prodHeaders = await keyHeaders('key_sim000001', ['workflows:read']);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

function seed(id: string): Record<string, unknown> {
  const list = JsonObject.parse(seedsJson)['workflows'];
  if (!Array.isArray(list)) throw new Error('seed file has no workflows array');
  const found = list.map((w) => JsonObject.parse(w)).find((w) => w['id'] === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return found;
}

const simulate = (
  h: ApiHarness,
  body: unknown,
  headers: Record<string, string> = h === prod ? prodHeaders : JSON_HEADERS,
) =>
  h.app.inject({
    method: 'POST',
    url: '/sandbox/simulate',
    headers,
    payload: JSON.stringify(body),
  });

const lines = (body: string) =>
  body
    .trimEnd()
    .split('\n')
    .map((l) => SimulationEvent.parse(JSON.parse(l)));

const rowCounts = async (h: ApiHarness) => {
  const count = async (table: 'runs' | 'steps' | 'workflows' | 'approvals') =>
    Number(
      (
        await h.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    );
  return {
    runs: await count('runs'),
    steps: await count('steps'),
    workflows: await count('workflows'),
    approvals: await count('approvals'),
  };
};

describe('POST /sandbox/simulate (REQ-333)', () => {
  it('REQ-333: answers NDJSON events ending in end, in both profiles, and writes no row', async () => {
    for (const h of [graded, prod]) {
      const before = await rowCounts(h);
      const res = await simulate(h, {
        definition: seed('wf_support_triage'),
        trigger: {
          body: { message: 'refund please', order_id: 'ord_1001', customer_email: 'a@b.test' },
        },
        ai: {
          classify: {
            answer: { category: 'refund_request', priority: 'high', summary: 'refund' },
          },
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/x-ndjson; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-store');
      const events = lines(res.body);
      expect(events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded', steps_executed: 5 });
      expect(events.some((e) => e.type === 'approval' && e.node_id === 'refund_gate')).toBe(true);
      expect(await rowCounts(h)).toEqual(before);
    }
  });

  it("REQ-333: a definition publish would refuse gets publish's 422 with every detail", async () => {
    const definition = {
      ...seed('wf_support_triage'),
      nodes: [{ id: 'classify', type: 'teleport', params: {}, next: 'ghost' }],
    };
    const res = await simulate(graded, { definition });
    expect(res.statusCode).toBe(422);
    const body = ErrorBody.parse(JSON.parse(res.body));
    expect(body.error.code).toBe('invalid_node_type');
    expect(body.error.details?.length).toBeGreaterThan(0);
  });

  it('REQ-333: unknown keys and oversized fixture maps are 400', async () => {
    const unknown = await simulate(graded, { definition: seed('wf_runaway'), mystery: true });
    expect(unknown.statusCode).toBe(400);
    const pins = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`n${String(i)}`, {}]));
    const many = await simulate(graded, { definition: seed('wf_runaway'), pins });
    expect(many.statusCode).toBe(400);
  });

  it('REQ-333: needs the Bearer token like every platform route', async () => {
    const res = await simulate(
      graded,
      { definition: seed('wf_runaway') },
      { 'content-type': 'application/json' },
    );
    expect(res.statusCode).toBe(401);
  });

  it('REQ-333: production requires workflows:read from an API key when the demo token is disabled', async () => {
    const body = { definition: seed('wf_runaway') };
    const runsReader = await keyHeaders('key_sim000002', ['runs:read']);
    expect((await simulate(prod, body, JSON_HEADERS)).statusCode).toBe(401);
    expect((await simulate(prod, body, runsReader)).statusCode).toBe(403);
  });

  it('REQ-333: the runaway seed stops at its step cap inside one call', async () => {
    const res = await simulate(prod, {
      definition: seed('wf_runaway'),
      http: { check_order: { status: 200, body: { status: 'processing' } } },
    });
    expect(res.statusCode).toBe(200);
    expect(lines(res.body).at(-1)).toMatchObject({ type: 'end', status: 'failed' });
  });
});

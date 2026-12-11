import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Prompt, PromptHistory, PromptList, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-282: the prompt registry. Prompts are versions addressed by sha256; an ai node names one as
// {"$prompt": hash}; publish freezes the text into the version, so runs never read the registry.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

let on: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

beforeAll(async () => {
  [on, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_PROMPT_REGISTRY: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), off.close(), graded.close()]);
});

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

function def(id: string, prompt: unknown): Record<string, unknown> {
  return {
    id,
    name: `Prompt ${id}`,
    trigger: { type: 'manual' },
    entry: 'classify',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'classify',
        type: 'ai',
        params: {
          prompt,
          output_schema: {
            type: 'object',
            properties: { category: { type: 'string', enum: ['a', 'b'] } },
            required: ['category'],
          },
        },
        next: null,
      },
    ],
  };
}

const TEXT_1 = 'Classify: {{trigger.body.message}}';
const TEXT_2 = 'Classify this ticket: {{trigger.body.message}}';

describe('REQ-282: prompt registry', () => {
  it('REQ-282: saves versions addressed by sha256, keeps the same text as one version, lists and audits', async () => {
    const first = await post(on, '/ai/prompts/triage', { body: TEXT_1 });
    expect(first.statusCode, first.body).toBe(201);
    expect(Prompt.parse(JSON.parse(first.body))).toMatchObject({
      name: 'triage',
      version: 1,
      hash: sha(TEXT_1),
      body: TEXT_1,
      // REQ-790: the demo token is named one way across version authors (D-2621).
      created_by: 'demo-token',
    });
    const same = await post(on, '/ai/prompts/triage', { body: TEXT_1 });
    expect(same.statusCode, same.body).toBe(200);
    expect(Prompt.parse(JSON.parse(same.body)).version).toBe(1);
    const second = await post(on, '/ai/prompts/triage', { body: TEXT_2 });
    expect(second.statusCode).toBe(201);

    const list = PromptList.parse(JSON.parse((await get(on, '/ai/prompts')).body)).prompts;
    expect(list.find((p) => p.name === 'triage')).toMatchObject({ version: 2, hash: sha(TEXT_2) });
    const history = PromptHistory.parse(JSON.parse((await get(on, '/ai/prompts/triage')).body));
    expect(history.versions.map((v) => v.version)).toEqual([2, 1]);

    const audit = await on.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('action', '=', 'prompt_saved')
      .where('target_id', '=', 'triage')
      .execute();
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain('Classify');
  });

  it('REQ-282: refuses a bad name or an empty or oversized text, and answers 404 for an unknown prompt', async () => {
    expect((await post(on, '/ai/prompts/Bad%20Name', { body: 'x' })).statusCode).toBe(400);
    expect((await post(on, '/ai/prompts/ok', { body: '' })).statusCode).toBe(400);
    // 16,385 three-byte characters: under the contract's character count, over the byte limit.
    const wide = await post(on, '/ai/prompts/wide', { body: '€'.repeat(16_385) });
    expect(wide.statusCode, wide.body).toBe(400);
    expect(errorOf(wide.body).code).toBe('invalid_request');
    const missing = await get(on, '/ai/prompts/nope');
    expect(missing.statusCode).toBe(404);
  });

  it('REQ-282: publish freezes the named text into the version and the run snapshot, and the draft keeps the reference', async () => {
    const saved = Prompt.parse(
      JSON.parse((await post(on, '/ai/prompts/frozen', { body: TEXT_1 })).body),
    );
    const ref = { $prompt: saved.hash };
    expect((await post(on, '/workflows', def('wf_prompt_ref', ref))).statusCode).toBe(201);
    const published = await post(on, '/workflows/wf_prompt_ref/publish');
    expect(published.statusCode, published.body).toBe(200);

    // A newer version of the prompt changes nothing that already published.
    expect((await post(on, '/ai/prompts/frozen', { body: TEXT_2 })).statusCode).toBe(201);

    const version = await on.tdb.pool.query<{ definition: { nodes: { params: unknown }[] } }>(
      `SELECT definition FROM workflow_versions WHERE workflow_id = 'wf_prompt_ref' AND version = 1`,
    );
    expect(version.rows[0]?.definition.nodes[0]?.params).toMatchObject({ prompt: TEXT_1 });
    const draft = await on.tdb.pool.query<{ definition: { nodes: { params: unknown }[] } }>(
      `SELECT definition FROM workflows WHERE id = 'wf_prompt_ref'`,
    );
    expect(draft.rows[0]?.definition.nodes[0]?.params).toMatchObject({ prompt: ref });

    const trig = await post(on, '/workflows/wf_prompt_ref/trigger', { input: { message: 'hi' } });
    expect(trig.statusCode, trig.body).toBe(202);
    const runId = TriggerResponse.parse(JSON.parse(trig.body)).run_id;
    const snap = await on.tdb.pool.query<{ s: { nodes: { params: unknown }[] } }>(
      'SELECT definition_snapshot AS s FROM runs WHERE id = $1',
      [runId],
    );
    expect(snap.rows[0]?.s.nodes[0]?.params).toMatchObject({ prompt: TEXT_1 });

    // Publishing again with the same reference serves the same version (REQ-220).
    expect((await post(on, '/workflows/wf_prompt_ref/publish')).statusCode).toBe(200);
    const versions = await on.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workflow_versions WHERE workflow_id = 'wf_prompt_ref'`,
    );
    expect(versions.rows[0]?.n).toBe(1);
  });

  it('REQ-282: publish and validate refuse an unknown hash or a malformed reference as invalid_prompt_ref', async () => {
    const unknown = { $prompt: 'e'.repeat(64) };
    expect((await post(on, '/workflows', def('wf_prompt_unknown', unknown))).statusCode).toBe(201);
    const res = await post(on, '/workflows/wf_prompt_unknown/publish');
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body)).toMatchObject({
      code: 'invalid_prompt_ref',
      details: [{ code: 'invalid_prompt_ref', path: 'nodes.0.params.prompt' }],
    });
    const validated = await post(on, '/workflows/validate', def('wf_x', { $prompt: 'short' }));
    expect(validated.statusCode, validated.body).toBe(200);
    expect(JSON.parse(validated.body)).toMatchObject({
      errors: [{ code: 'invalid_prompt_ref', path: 'nodes.0.params.prompt' }],
    });
  });

  it('REQ-282: accepts a 32 KiB prompt however its JSON is escaped, and refuses a lone surrogate', async () => {
    // 8,000 four-byte characters, sent as an ASCII-only client writes them: about 96 KB on the wire.
    const emoji = '\u{1F600}'.repeat(8_000);
    const escaped = JSON.stringify({ body: emoji }).replace(
      /[\u0080-￿]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    const wide = await on.app.inject({
      method: 'POST',
      url: '/ai/prompts/emoji',
      headers: JSON_AUTH,
      payload: escaped,
    });
    expect(wide.statusCode, wide.body).toBe(201);
    expect(Prompt.parse(JSON.parse(wide.body)).hash).toBe(sha(emoji));

    const lone = await post(on, '/ai/prompts/lone', { body: 'before \ud800 after' });
    expect(lone.statusCode, lone.body).toBe(400);
    expect(errorOf(lone.body).code).toBe('invalid_request');
  });

  it('REQ-282: publish refuses a stored text whose sha256 is not the hash it is filed under', async () => {
    const forged = sha('the text the hash was made from');
    await on.tdb.pool.query(
      `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
       SELECT workspace_id, 'forged', 1, $1, 'some other text', 'test' FROM workflows LIMIT 1`,
      [forged],
    );
    expect(
      (await post(on, '/workflows', def('wf_prompt_forged', { $prompt: forged }))).statusCode,
    ).toBe(201);
    const res = await post(on, '/workflows/wf_prompt_forged/publish');
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body)).toMatchObject({
      code: 'invalid_prompt_ref',
      details: [{ code: 'invalid_prompt_ref', path: 'nodes.0.params.prompt' }],
    });
  });

  it('REQ-282: publish refuses a definition whose frozen prompts pass the 1 MiB definition cap', async () => {
    const big = Prompt.parse(
      JSON.parse((await post(on, '/ai/prompts/big', { body: 'x'.repeat(32_000) })).body),
    );
    const many = def('wf_prompt_big', { $prompt: big.hash });
    const nodes = Array.from({ length: 40 }, (_, i) => ({
      id: `n${String(i)}`,
      type: 'ai',
      params: {
        prompt: { $prompt: big.hash },
        output_schema: {
          type: 'object',
          properties: { category: { type: 'string', enum: ['a', 'b'] } },
          required: ['category'],
        },
      },
      next: i === 39 ? null : `n${String(i + 1)}`,
    }));
    const body = { ...many, entry: 'n0', limits: { max_steps: 50 }, nodes };
    const created = await post(on, '/workflows', body);
    expect(created.statusCode, created.body).toBe(201);
    const res = await post(on, '/workflows/wf_prompt_big/publish');
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body).code).toBe('invalid_prompt_ref');
    expect(errorOf(res.body).message).toMatch(/1 MiB/);
    const versions = await on.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workflow_versions WHERE workflow_id = 'wf_prompt_big'`,
    );
    expect(versions.rows[0]?.n).toBe(0);
  });

  it('REQ-282: with the flag off the routes are absent and a reference is just a wrong-typed prompt', async () => {
    expect((await get(off, '/ai/prompts')).statusCode).toBe(404);
    expect((await get(graded, '/ai/prompts')).statusCode).toBe(404);
    const ref = { $prompt: sha(TEXT_1) };
    expect((await post(off, '/workflows', def('wf_prompt_off', ref))).statusCode).toBe(201);
    const res = await post(off, '/workflows/wf_prompt_off/publish');
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).code).not.toBe('invalid_prompt_ref');
  });

  it('REQ-282: the graded document has neither the routes nor the code; production with the flag has both', async () => {
    const gradedDoc = (await get(graded, '/docs/json')).body;
    expect(gradedDoc).not.toContain('/ai/prompts');
    expect(gradedDoc).not.toContain('invalid_prompt_ref');
    const productionDoc = (await get(on, '/docs/json')).body;
    expect(productionDoc).toContain('/ai/prompts');
    expect(productionDoc).toContain('invalid_prompt_ref');
  });
});

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, EvalSuite } from '@relay/contract';
import { DEFAULT_ORG_ID } from '@relay/db';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-500 with REQ-282: an eval suite's prompt may name a prompt registry version as
// {"$prompt": hash}; the save freezes its text into the suite version, as publish does.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

let on: ApiHarness;
let noRegistry: ApiHarness;

beforeAll(async () => {
  [on, noRegistry] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_EVAL_SUITES: 'true',
        RELAY_PROMPT_REGISTRY: 'true',
      },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EVAL_SUITES: 'true' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([on.close(), noRegistry.close()]);
});

const post = (h: ApiHarness, url: string, payload: unknown) =>
  h.app.inject({ method: 'POST', url, headers: JSON_AUTH, payload: JSON.stringify(payload) });
const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

const SCHEMA = {
  type: 'object',
  required: ['category'],
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
};
const suite = (prompt: unknown, expectedVersion = 0) => ({
  expectedVersion,
  prompt,
  output_schema: SCHEMA,
  model: null,
  cases: [{ id: 'refund', input: { subject: 'Refund please' }, expected: { category: 'billing' } }],
});

const V1 = 'Classify this ticket: {{trigger.body.subject}}';
const V2 = 'Classify this support ticket by its subject: {{trigger.body.subject}}';

describe('eval suite prompt references (REQ-500)', () => {
  it('REQ-500: a suite saved with {"$prompt": hash} stores that version\'s text, and a newer registry version changes nothing', async () => {
    expect((await post(on, '/ai/prompts/triage-classify', { body: V1 })).statusCode).toBe(201);
    const saved = await post(on, '/ai/eval-suites/ref-frozen', suite({ $prompt: sha(V1) }));
    expect(saved.statusCode, saved.body).toBe(201);
    expect(EvalSuite.parse(saved.json())).toMatchObject({
      version: 1,
      prompt: V1,
      prompt_sha256: sha(V1),
    });

    expect((await post(on, '/ai/prompts/triage-classify', { body: V2 })).statusCode).toBe(201);
    const read = EvalSuite.parse((await get(on, '/ai/eval-suites/ref-frozen')).json());
    expect([read.version, read.prompt]).toEqual([1, V1]);

    // The same reference again is the same suite: 200, no new version.
    const again = await post(on, '/ai/eval-suites/ref-frozen', suite({ $prompt: sha(V1) }, 1));
    expect(again.statusCode).toBe(200);
    // Moving to the newer version stores version 2 with its text.
    const moved = await post(on, '/ai/eval-suites/ref-frozen', suite({ $prompt: sha(V2) }, 1));
    expect(moved.statusCode).toBe(201);
    expect(EvalSuite.parse(moved.json())).toMatchObject({ version: 2, prompt: V2 });
  });

  it('REQ-500: inline text and a reference to the same text are one suite version', async () => {
    const TEXT = 'Route this ticket: {{trigger.body.subject}}';
    await post(on, '/ai/prompts/route-text', { body: TEXT });
    expect((await post(on, '/ai/eval-suites/same-text', suite(TEXT))).statusCode).toBe(201);
    const ref = await post(on, '/ai/eval-suites/same-text', suite({ $prompt: sha(TEXT) }, 1));
    expect(ref.statusCode).toBe(200);
    expect(EvalSuite.parse(ref.json()).prompt_sha256).toBe(sha(TEXT));
  });

  it('REQ-500: a hash no prompt in the workspace has is 422 invalid_prompt_ref at prompt, storing nothing', async () => {
    const res = await post(on, '/ai/eval-suites/ref-missing', suite({ $prompt: 'a'.repeat(64) }));
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body)).toMatchObject({
      code: 'invalid_prompt_ref',
      details: [{ code: 'invalid_prompt_ref', path: 'prompt' }],
    });
    expect((await get(on, '/ai/eval-suites/ref-missing')).statusCode).toBe(404);
  });

  it.each([
    [{ $prompt: 'not-a-hash' }],
    [{ $prompt: 'A'.repeat(64) }],
    [{ $prompt: 'a'.repeat(64), extra: true }],
    [{}],
  ])('REQ-500: a malformed reference %j is 400 and stores nothing', async (prompt) => {
    const res = await post(on, '/ai/eval-suites/ref-malformed', suite(prompt));
    expect(res.statusCode).toBe(400);
    expect((await get(on, '/ai/eval-suites/ref-malformed')).statusCode).toBe(404);
  });

  it('REQ-500: without the prompt registry a reference is 422 invalid_prompt_ref and inline prompts still save', async () => {
    const res = await post(noRegistry, '/ai/eval-suites/ref-off', suite({ $prompt: sha(V1) }));
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body)).toMatchObject({ code: 'invalid_prompt_ref' });
    expect(errorOf(res.body).message).toContain('RELAY_PROMPT_REGISTRY');
    expect((await post(noRegistry, '/ai/eval-suites/ref-off', suite(V1))).statusCode).toBe(201);
  });

  it('REQ-500: the audit event names the reference, never the text', async () => {
    const TEXT = 'Audit this ticket: {{trigger.body.subject}}';
    await post(on, '/ai/prompts/audit-text', { body: TEXT });
    await post(on, '/ai/eval-suites/ref-audited', suite({ $prompt: sha(TEXT) }));
    const { rows } = await on.tdb.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events
       WHERE action = 'eval_suite_saved' AND target_id = 'ref-audited'`,
    );
    expect(rows).toEqual([
      {
        summary: {
          name: 'ref-audited',
          version: 1,
          model: null,
          case_count: 1,
          prompt_ref: sha(TEXT),
        },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('Audit this ticket');
  });

  it("REQ-500: another workspace's prompt is never found, even by its exact hash", async () => {
    const TEXT = 'Theirs: {{trigger.body.subject}}';
    await on.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_prompts_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    await on.tdb.pool.query(
      `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
       VALUES ('ws_prompts_other', 'theirs', 1, $1, $2, 'someone')`,
      [sha(TEXT), TEXT],
    );
    const res = await post(on, '/ai/eval-suites/ref-theirs', suite({ $prompt: sha(TEXT) }));
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body)).toMatchObject({ code: 'invalid_prompt_ref' });
    expect((await get(on, '/ai/eval-suites/ref-theirs')).statusCode).toBe(404);
  });

  it('REQ-500: a stored prompt whose text no longer hashes to its address is refused', async () => {
    const TEXT = 'Tampered: {{trigger.body.subject}}';
    await post(on, '/ai/prompts/tampered', { body: TEXT });
    // Only the database owner could do this; the save must not trust the row.
    await on.tdb.pool.query(`UPDATE prompts SET body = $1 WHERE hash = $2`, [
      'Something else: {{trigger.body.subject}}',
      sha(TEXT),
    ]);
    const res = await post(on, '/ai/eval-suites/ref-tampered', suite({ $prompt: sha(TEXT) }));
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).message).toContain('does not hash to it');
  });
});

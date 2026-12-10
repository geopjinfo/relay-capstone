import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import {
  createMockEmbedder,
  loadCatalog,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type Embedder,
} from '@relay/engine';
import { compile } from '@relay/nl-compiler';
import { recordedLabelOf } from '../../../src/compiler-provider.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { labelledCompile } from '../../../src/services/compile-binding.js';
import type { CompileFn } from '../../../src/services/compile-service.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { catalogJson, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-754 part two (D-2235, D-2236): in multi mode the api's NL compiler and knowledge-base uploads
// spend the operator's keys only for an org whose plan grants operator_ai_key, and book what they
// spent; any other org gets 403 ai_key_required before a call. Runs on a relay_api login so the
// org and workspace policies apply.
const GRANTED = DEFAULT_WORKSPACE_ID;
const REFUSED = 'ws_aikey_b';
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_KNOWLEDGE_BASE: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };
const catalog = loadCatalog(catalogJson);

const WORKFLOW = JSON.stringify({
  kind: 'workflow',
  explanation: 'Posts a note.',
  workflow: {
    trigger: { type: 'manual' },
    entry: 'note',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'note',
        type: 'notify',
        params: { channel: 'chat', to: '#t', message: 'hi' },
        next: null,
      },
    ],
  },
});

let modelCalls = 0;
const model: AiProvider = {
  complete(request: AiRequest): Promise<AiResponse> {
    modelCalls += 1;
    return Promise.resolve({
      text: WORKFLOW,
      usage: { prompt: 1_000, completion: 200 },
      model: request.model,
      finishReason: 'stop',
    });
  },
};
// The compiler as main.ts binds it, so the gate's onAnswer sees each answer.
const compileFn: CompileFn = (description, identity, onAnswer) =>
  labelledCompile(
    model,
    recordedLabelOf,
    (seen) =>
      compile(description, {
        ai: seen,
        catalog,
        model: 'gpt-6-luna',
        maxTokens: 2048,
        timeoutMs: 5_000,
        identity,
        questions: false,
      }),
    onAnswer,
  );

let embedCalls = 0;
const mock = createMockEmbedder();
const embedder: Embedder = {
  model: mock.model,
  async embed(texts, signal, onUsage) {
    embedCalls += 1;
    const out = await mock.embed(texts, signal);
    onUsage?.(50);
    return out;
  },
};

let owner: ApiHarness;
let h: ApiHarness;
let seq = 0;

async function key(workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_aik${String(++seq).padStart(5, '0')}`,
    name: 'aikey',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

const booked = async () =>
  (
    await owner.tdb.pool.query<{
      workspace_id: string;
      origin: string;
      ref: string;
      prompt_tokens: number;
      completion_tokens: number;
      cost_micros: string | null;
    }>(
      `SELECT workspace_id, origin, ref, prompt_tokens, completion_tokens, cost_micros
         FROM ai_operator_usage ORDER BY id`,
    )
  ).rows;

const compileAs = (headers: Record<string, string>) =>
  h.app.inject({
    method: 'POST',
    url: '/workflows/compile',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ description: 'Post a note in chat.' }),
  });

// Uploads go through the owner-login api: on a relay_api login the upload's FOR SHARE read of its
// base (getForWrite) fails 42501 on knowledge_bases, where 0105 grants only SELECT, INSERT, DELETE.
async function uploadAs(headers: Record<string, string>, base: string) {
  const made = await owner.app.inject({
    method: 'POST',
    url: '/knowledge-bases',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: base }),
  });
  expect(made.statusCode, made.body).toBe(201);
  return owner.app.inject({
    method: 'POST',
    url: `/knowledge-bases/${base}/documents`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ title: 'Handbook', text: 'Refunds take five days.' }),
  });
}

describe("the api's model calls on the operator's key in multi mode (REQ-754 part two)", () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    const spend = {
      compile: compileFn,
      embedder,
      operatorKeySpend: { compileModel: 'gpt-6-luna', embeddings: true },
    };
    owner = await startApi({ env: ENV, ...spend });
    await owner.tdb.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_aikey_b', 'B');
      INSERT INTO workspaces (id, org_id, name) VALUES ('${REFUSED}', 'org_aikey_b', 'B');
      UPDATE org_plans SET limits = '{"operator_ai_key": true}' WHERE org_id = 'org_default'`);
    const login = `relay_aikey_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await owner.tdb.pool.query(
      `CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`,
    );
    const url = new URL(owner.tdb.url);
    url.username = login;
    url.password = password;
    h = await startApi({
      database: owner.tdb,
      purgeLogin: false,
      env: { ...ENV, DATABASE_URL: url.toString() },
      ...spend,
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it('REQ-754: an org without the grant gets 403 ai_key_required from the compiler and an upload, with no call made and nothing stored or booked', async () => {
    const b = await key(REFUSED);
    const res = await compileAs(b);
    expect(res.statusCode, res.body).toBe(403);
    expect(ErrorBody.parse(res.json()).error.code).toBe('ai_key_required');
    const up = await uploadAs(b, 'handbook_b');
    expect(up.statusCode, up.body).toBe(403);
    expect(ErrorBody.parse(up.json()).error.code).toBe('ai_key_required');
    expect(modelCalls).toBe(0);
    expect(embedCalls).toBe(0);
    const chunks = await owner.tdb.pool.query(`SELECT 1 FROM kb_chunks WHERE workspace_id = $1`, [
      REFUSED,
    ]);
    expect(chunks.rowCount).toBe(0);
    expect(await booked()).toEqual([]);
  });

  it("REQ-754: a granted org compiles and uploads on the operator's key, each booked to its workspace and priced", async () => {
    const a = await key(GRANTED);
    const res = await compileAs(a);
    expect(res.statusCode, res.body).toBe(201);
    const up = await uploadAs(a, 'handbook_a');
    expect(up.statusCode, up.body).toBe(201);
    const rows = await booked();
    // 1,000 in and 200 out at gpt-6-luna's $0.10 and $0.50 a million: 200 micros. The mock
    // embedder's model has no price, so its 50 tokens are kept unpriced.
    expect(rows).toEqual([
      expect.objectContaining({
        workspace_id: GRANTED,
        origin: 'compile',
        prompt_tokens: 1_000,
        completion_tokens: 200,
        cost_micros: '200',
      }),
      {
        workspace_id: GRANTED,
        origin: 'embedding',
        ref: 'handbook_a',
        prompt_tokens: 50,
        completion_tokens: 0,
        cost_micros: null,
      },
    ]);
    expect(rows[0]?.ref).toMatch(/^wf_nl_/);
  });
});

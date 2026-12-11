import { afterAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@relay/db';
import { aiKeyPolicyFor, retrieveOperatorKeyFor } from '../../src/compose.js';
import { loadWorkerConfig, type WorkerConfig } from '../../src/config.js';

// A pool connects on its first query, and building the policy runs none.
const pool = createPool(
  {
    connectionString: 'postgres://relay:relay@127.0.0.1:1/relay',
    max: 1,
    applicationName: 'relay-worker:test',
    statementTimeoutMs: 1_000,
    idleInTransactionTimeoutMs: 1_000,
  },
  { onIdleClientError: () => undefined },
);
const db = createDb(pool);
const base = loadWorkerConfig({
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
});

function config(
  tenancy: WorkerConfig['tenancy'],
  provider: WorkerConfig['ai']['provider'],
): WorkerConfig {
  return { ...base, tenancy, ai: { ...base.ai, provider } };
}

afterAll(async () => {
  await pool.end();
});

describe('aiKeyPolicyFor (REQ-754)', () => {
  it('REQ-754: single mode builds no key policy, whatever the provider', () => {
    for (const provider of ['mock', 'recorded', 'direct', 'prism'] as const)
      expect(aiKeyPolicyFor(config('single', provider), db)).toBeNull();
  });

  it('REQ-754: a multi-mode worker on AI_PROVIDER=mock or recorded spends no key and builds no policy', () => {
    expect(aiKeyPolicyFor(config('multi', 'mock'), db)).toBeNull();
    expect(aiKeyPolicyFor(config('multi', 'recorded'), db)).toBeNull();
  });

  it('REQ-754: only a multi-mode worker on AI_PROVIDER=direct or prism builds a key policy', () => {
    expect(aiKeyPolicyFor(config('multi', 'direct'), db)).not.toBeNull();
    expect(aiKeyPolicyFor(config('multi', 'prism'), db)).not.toBeNull();
  });
});

describe('aiKeyPolicyFor with per-org model routes (REQ-719 part three)', () => {
  const routed = (tenancy: WorkerConfig['tenancy'], provider: WorkerConfig['ai']['provider']) => {
    const c = config(tenancy, provider);
    return {
      ...c,
      ai: { ...c.ai, orgRoutes: [{ orgId: 'org_a', baseUrl: 'http://model-a:9212/v1' }] },
    };
  };

  it('REQ-719: a multi-mode worker with org routes builds a policy whatever its provider', () => {
    for (const provider of ['mock', 'direct', 'prism'] as const)
      expect(aiKeyPolicyFor(routed('multi', provider), db)).not.toBeNull();
  });

  it('REQ-719: single mode builds none, even if routes were set', () => {
    expect(aiKeyPolicyFor(routed('single', 'mock'), db)).toBeNull();
  });
});

describe('retrieveOperatorKeyFor (REQ-754 part two)', () => {
  const embeddings = (p: 'mock' | 'openai') => ({
    EMBEDDINGS_PROVIDER: p,
    EMBEDDINGS_SEND_DIMENSIONS: true,
    EMBEDDINGS_TIMEOUT_MS: 30_000,
  });

  it("REQ-754: only multi mode on the openai embedder gates a retrieve query on the org's grant", () => {
    expect(
      retrieveOperatorKeyFor({ tenancy: 'single', embeddings: embeddings('openai') }, db),
    ).toEqual({});
    expect(
      retrieveOperatorKeyFor({ tenancy: 'multi', embeddings: embeddings('mock') }, db),
    ).toEqual({});
    expect(
      retrieveOperatorKeyFor({ tenancy: 'multi', embeddings: embeddings('openai') }, db)
        .operatorKey,
    ).toBeDefined();
  });
});

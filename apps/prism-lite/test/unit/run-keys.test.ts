import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { hashKey } from '../../src/domain/keys.js';
import type { RunKeyRepository } from '../../src/repositories/run-key-repository.js';
import { createRunKeys } from '../../src/services/run-keys.js';

const limits = { rpmLimit: 600, monthlyBudgetMicros: 100_000_000 };

function harness(set?: RunKeyRepository['set']) {
  const repo = {
    set: vi.fn<RunKeyRepository['set']>(set ?? ((ws) => Promise.resolve(`run:${ws}`))),
  };
  const service = createRunKeys({ repo, limits });
  const adminToken = randomUUID();
  const app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: { completions: vi.fn() },
    runKeys: { adminToken, service },
  });
  return { app, repo, headers: { authorization: `Bearer ${adminToken}` } };
}

describe('workspace run keys (REQ-416 part one)', () => {
  it('REQ-416: minting answers a fresh key once and stores only its hash, with the configured limits', async () => {
    const h = harness();
    try {
      const url = '/admin/workspaces/ws_a/run-key';
      expect((await h.app.inject({ method: 'POST', url })).statusCode).toBe(401);
      expect(h.repo.set).not.toHaveBeenCalled();
      const first = await h.app.inject({ method: 'POST', url, headers: h.headers });
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      const body = first.json<{ keyId: string; key: string }>();
      expect(body.keyId).toBe('run:ws_a');
      expect(body.key).toMatch(/^prk_[A-Za-z0-9_-]{43}$/);
      expect(h.repo.set).toHaveBeenCalledWith('ws_a', hashKey(body.key), limits);
      const second = await h.app.inject({ method: 'POST', url, headers: h.headers });
      expect(second.json<{ key: string }>().key).not.toBe(body.key);
    } finally {
      await h.app.close();
    }
  });

  it('REQ-416: a bad workspace is a 400 and a database failure a 500 that names nothing', async () => {
    const h = harness(() => Promise.reject(new Error(`duplicate key ${'f'.repeat(64)}`)));
    try {
      const bad = await h.app.inject({
        method: 'POST',
        url: '/admin/workspaces/-bad/run-key',
        headers: h.headers,
      });
      expect(bad.statusCode).toBe(400);
      const failed = await h.app.inject({
        method: 'POST',
        url: '/admin/workspaces/ws_a/run-key',
        headers: h.headers,
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain('f'.repeat(64));
    } finally {
      await h.app.close();
    }
  });

  it('REQ-416: a taken run key id is a 409 and a malformed body a 400, neither naming the hash', async () => {
    const taken = Object.assign(new Error(`run key ${'e'.repeat(64)} is taken`), { code: '23505' });
    const h = harness(() => Promise.reject(taken));
    try {
      const url = '/admin/workspaces/ws_a/run-key';
      const conflict = await h.app.inject({ method: 'POST', url, headers: h.headers });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json<{ error: { code: string } }>().error.code).toBe('run_key_taken');
      expect(conflict.body).not.toContain('e'.repeat(64));
      const malformed = await h.app.inject({
        method: 'POST',
        url,
        headers: { ...h.headers, 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json<{ error: { code: string } }>().error.code).toBe('invalid_request');
    } finally {
      await h.app.close();
    }
  });

  it('REQ-416: without connections there is no run key route', async () => {
    const app = buildApp({ logger: pino({ level: 'silent' }), chat: { completions: vi.fn() } });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/admin/workspaces/ws_a/run-key',
        headers: { authorization: 'Bearer x' },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

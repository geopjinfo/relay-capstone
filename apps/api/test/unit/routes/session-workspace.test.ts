import { fastify } from 'fastify';
import { describe, expect, it } from 'vitest';
import { ADMIN_SESSION, sessionWorkspace } from '../../../src/routes/session-workspace.js';

async function answer(options?: Parameters<typeof sessionWorkspace>[2]) {
  const app = fastify();
  app.get('/x', async (req, reply) => {
    const workspaceId = sessionWorkspace(req, reply, options);
    if (workspaceId === undefined) return reply;
    return { workspaceId };
  });
  const res = await app.inject({ method: 'GET', url: '/x' });
  await app.close();
  return res;
}

describe('sessionWorkspace', () => {
  it('REQ-790: without a session it answers 403 and leaves caching alone by default', async () => {
    const res = await answer();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: { code: 'forbidden', message: 'A session is required' },
    });
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('REQ-790: the admin preset says who may call it and marks the answer no-store', async () => {
    const res = await answer(ADMIN_SESSION);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: { code: 'forbidden', message: 'An admin session is required' },
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

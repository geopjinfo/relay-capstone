import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fastify } from 'fastify';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { ChatController } from '../../src/controllers/chat-controller.js';
import { chatRoutes, type PrismFastify } from '../../src/routes/chat-routes.js';
import type { ChatReply } from '../../src/services/gateway-service.js';

describe('chat routes: streaming', () => {
  it('REQ-523: a stalled client has its response destroyed when the stream closes the sink', async () => {
    const reply: ChatReply = {
      status: 200,
      headers: {},
      body: undefined,
      stream: {
        // Writes one event, then closes the sink as the gateway does after its idle limit.
        pipe: async (sink) => {
          await sink.write('data: {}\n\n');
          sink.close();
        },
      },
    };
    const controller = { completions: () => Promise.resolve(reply) } as unknown as ChatController;
    const app: PrismFastify = fastify({ loggerInstance: pino({ level: 'silent' }) });
    chatRoutes(app, controller);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const { port } = app.server.address() as AddressInfo;
      const outcome = await new Promise<string>((resolve) => {
        const req = httpRequest(
          {
            port,
            host: '127.0.0.1',
            method: 'POST',
            path: '/v1/chat/completions',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.on('data', () => undefined);
            res.on('error', () => resolve('destroyed'));
            // A clean end leaves the response complete; a destroyed socket cuts it short.
            res.on('close', () => resolve(res.complete ? 'ended' : 'destroyed'));
          },
        );
        req.on('error', () => resolve('destroyed'));
        req.end('{}');
      });
      expect(outcome).toBe('destroyed');
    } finally {
      await app.close();
    }
  });
});

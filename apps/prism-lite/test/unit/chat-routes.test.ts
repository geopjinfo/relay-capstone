import { request as httpRequest } from 'node:http';
import { fastify } from 'fastify';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { chatRoutes, type PrismFastify } from '../../src/routes/chat-routes.js';
import type { ChatReply, GatewayService } from '../../src/services/gateway-service.js';

const BODY = JSON.stringify({
  model: 'fast',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
});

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
    const gateway: GatewayService = { chat: () => Promise.resolve(reply) };
    const app: PrismFastify = fastify({ loggerInstance: pino({ level: 'silent' }) });
    chatRoutes(app, createChatController(gateway));
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const outcome = await new Promise<string>((resolve) => {
        const req = httpRequest(
          {
            port: Number(new URL(address).port),
            host: '127.0.0.1',
            method: 'POST',
            path: '/v1/chat/completions',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            res.on('error', () => {
              resolve('destroyed');
            });
            // A clean end leaves the response complete; a destroyed socket cuts it short.
            res.on('close', () => {
              resolve(res.complete ? 'ended' : 'destroyed');
            });
          },
        );
        req.on('error', () => {
          resolve('destroyed');
        });
        req.end(BODY);
      });
      expect(outcome).toBe('destroyed');
    } finally {
      await app.close();
    }
  });
});

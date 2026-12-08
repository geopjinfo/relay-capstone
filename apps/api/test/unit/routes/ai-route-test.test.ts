import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { AiRouteController } from '../../../src/controllers/ai-route-controller.js';
import { aiRouteRoutes } from '../../../src/routes/ai-route-routes.js';
import { permissionFor } from '../../../src/routes/route-scopes.js';

describe('route test endpoint (REQ-426 part one)', () => {
  it('REQ-426: POST /ai/routes/{alias}/test is session-only and needs the connection manager permission', async () => {
    const controller: AiRouteController = {
      list: vi.fn(),
      history: vi.fn(),
      save: vi.fn(),
      retire: vi.fn(),
      test: vi.fn(),
    };
    const app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_PROFILE: 'production',
        RELAY_API_KEYS: 'false',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [aiRouteRoutes(controller)],
        publicRoutes: [],
      },
    );
    try {
      await app.ready();
      const test = app.swagger().paths?.['/ai/routes/{alias}/test']?.post;
      expect(test?.security).toEqual([{ session: [] }]);
      expect(Object.keys(test?.responses ?? {})).toEqual(
        expect.arrayContaining(['200', '404', '409']),
      );
      expect(permissionFor('POST', '/ai/routes/:alias/test')).toEqual(
        permissionFor('POST', '/ai/routes/:alias'),
      );
    } finally {
      await app.close();
    }
  });
});

import { GradedStats, ProductionStats, Stats } from '@relay/contract';
import { pino } from 'pino';
import { expect, it } from 'vitest';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createStatsController } from '../../../src/controllers/stats-controller.js';
import { statsRoutes } from '../../../src/routes/stats-routes.js';
import { ok } from '../../../src/services/result.js';

it.each([
  ['graded', { manual: 3, webhook: 1 }],
  ['production', { manual: 3, webhook: 1, on_failure: 2 }],
] as const)('REQ-238: GET /stats returns the %s trigger breakdown', async (profile, byTrigger) => {
  const token = 't'.repeat(43);
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
    RELAY_DEMO_TOKEN: token,
    RELAY_DEMO_TOKEN_DISABLED: 'false',
    RELAY_PROFILE: profile,
    RELAY_API_KEYS: 'false',
    RELAY_LOCAL_LOGIN: 'false',
  });
  const now = '2026-12-03T00:00:00Z';
  const controller = createStatsController({
    get: ({ bucket }) =>
      Promise.resolve(
        ok({
          from: '2026-12-02T00:00:00Z',
          to: now,
          bucket,
          stats: {
            total: 6,
            byStatus: {
              queued: 6,
              running: 0,
              waiting_approval: 0,
              succeeded: 0,
              failed: 0,
              cancelled: 0,
            },
            byTrigger: { manual: 3, webhook: 1, on_failure: 2 },
            durationP50Ms: null,
            durationP95Ms: null,
            aiTokensUsed: 0,
            approvalsPending: 0,
            series: [],
          },
        }),
      ),
    byWorkflow: () => Promise.reject(new Error('unexpected workflow stats request')),
    failures: () => Promise.reject(new Error('unexpected failure stats request')),
    aiSpend: () => Promise.reject(new Error('unexpected spend request')),
    aiSpendBreakdown: () => Promise.reject(new Error('unexpected breakdown request')),
  });
  const app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [statsRoutes(controller, { production: profile === 'production' })],
    publicRoutes: [],
  });
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/stats',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const schema = profile === 'graded' ? GradedStats : ProductionStats;
    const body = schema.parse(res.json());
    expect(Stats.parse(res.json())).toEqual(body);
    expect(body.runs.total).toBe(6);
    expect(body.runs.by_trigger).toEqual(byTrigger);
  } finally {
    await app.close();
  }
});

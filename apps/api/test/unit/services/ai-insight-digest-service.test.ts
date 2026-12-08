import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type {
  AiInsightDigest,
  AiInsightDigestRepository,
  UnitOfWork,
  WebhookDeriveRepository,
} from '@relay/db';
import { computeInsights } from '../../../src/lib/ai-insights.js';
import type { InsightWorder } from '../../../src/lib/insight-wording.js';
import { driftEventIdOf } from '../../../src/services/ai-drift-service.js';
import type { AiInsightService } from '../../../src/services/ai-insight-service.js';
import {
  createInsightDigestSweeper,
  digestEventIdOf,
  digestMonday,
} from '../../../src/services/ai-insight-digest-service.js';
import { ok } from '../../../src/services/result.js';

// REQ-599 part two, D-1742: which week the digest job makes, and when.

describe('digestMonday', () => {
  it('REQ-599: is the Monday that ends the last whole UTC week', () => {
    const at = (iso: string) => digestMonday(new Date(iso));
    expect(at('2026-12-07T00:00:00Z')).toBe('2026-12-07'); // a Monday
    expect(at('2026-12-13T23:59:59.999Z')).toBe('2026-12-07'); // that Sunday
    expect(at('2026-12-06T23:59:59.999Z')).toBe('2026-11-30');
    expect(at('2026-12-09T12:00:00Z')).toBe('2026-12-07');
    expect(at('2027-01-03T08:00:00Z')).toBe('2026-12-28'); // across a year
  });

  it('REQ-599: a digest event id is digits apart from run events, notices, flags and drift flags', () => {
    expect(digestEventIdOf('42')).toBe('0-10000000000000000042');
    // The same seq as a drift flag's must not make the same id: one endpoint subscribed to both
    // would otherwise keep only the first under the (endpoint, event) key.
    for (const seq of ['1', '42', '9223372036854775807']) {
      expect(digestEventIdOf(seq)).not.toBe(driftEventIdOf(seq));
      expect(digestEventIdOf(seq)).toMatch(/^[0-9]{1,20}-[0-9]{1,20}$/);
      expect(driftEventIdOf(seq)).toMatch(/^0-2[0-9]{19}$/);
      // Ids sent before D-1888 were `0-<seq>`; no new id of either kind can repeat one.
      expect([digestEventIdOf(seq), driftEventIdOf(seq)]).not.toContain(`0-${seq}`);
    }
    expect(() => driftEventIdOf('')).toThrow();
    // Test deliveries are `0-` and 19 digits; a digest id is 20.
    expect(digestEventIdOf('1').length - 2).toBe(20);
    expect(() => digestEventIdOf('12x')).toThrow();
  });
});

describe('insight digest job', () => {
  function harness(now: Date, worder?: InsightWorder) {
    const asked: string[] = [];
    const checked: string[] = [];
    const digests: AiInsightDigestRepository = {
      has: (weekFrom) => {
        checked.push(weekFrom);
        return Promise.resolve(false);
      },
      store: ({ id, weekFrom, insights }): Promise<AiInsightDigest> =>
        Promise.resolve({
          id,
          seq: '1',
          workspaceId: 'ws_default',
          weekFrom,
          weekTo: weekFrom,
          insights,
          createdAt: now,
        }),
      list: () => Promise.resolve([]),
    };
    const derive: WebhookDeriveRepository = {
      activeEndpoints: () => Promise.resolve([]),
      insert: () => Promise.resolve(0),
    };
    const uow: UnitOfWork<{
      aiInsightDigests: AiInsightDigestRepository;
      webhookDerive: WebhookDeriveRepository;
    }> = {
      transaction: (fn) => fn({ aiInsightDigests: digests, webhookDerive: derive }),
    };
    const insights: AiInsightService = {
      insights: (asOf) => {
        asked.push(asOf ?? 'now');
        return Promise.resolve(
          ok(
            computeInsights({
              asOf: new Date(`${asOf ?? ''}T00:00:00Z`),
              week: { weekMicros: '0', priorMicros: '0', workflows: [], prices: [] },
              budgets: [],
              openAnomalies: null,
            }),
          ),
        );
      },
    };
    const sweeper = createInsightDigestSweeper({
      uow,
      insights,
      workspaceId: 'ws_default',
      everyMs: 3_600_000,
      notify: true,
      log: pino({ level: 'silent' }),
      now: () => now,
      ...(worder === undefined ? {} : { worder }),
    });
    return { sweeper, asked, checked };
  }

  it('REQ-599: makes the week that just ended once a minute has passed, and never the week before', async () => {
    const early = harness(new Date('2026-12-07T00:00:30Z'));
    expect(await early.sweeper.sweep()).toBeNull();
    expect(early.checked).toEqual([]);
    expect(early.asked).toEqual([]);
    const settled = harness(new Date('2026-12-07T00:01:00Z'));
    const made = await settled.sweeper.sweep();
    expect(settled.checked).toEqual(['2026-11-30']);
    expect(settled.asked).toEqual(['2026-12-07']);
    expect(made?.insights).toMatchObject({ from: '2026-11-30', to: '2026-12-06' });
    const later = harness(new Date('2026-12-13T23:59:59Z'));
    await later.sweeper.sweep();
    expect(later.checked).toEqual(['2026-11-30']);
  });

  it('REQ-599: a worder that throws still leaves the week its template digest', async () => {
    const throwing: InsightWorder = { word: () => Promise.reject(new Error('kms down')) };
    const made = await harness(new Date('2026-12-07T00:01:00Z'), throwing).sweeper.sweep();
    expect(made?.insights.summary.source).toBe('template');
  });
});

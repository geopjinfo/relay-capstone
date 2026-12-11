// @vitest-environment jsdom
import { createMemoryHistory } from '@tanstack/react-router';
import { AiRequestListQuery } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  NO_AI_REQUEST_FILTER,
  aiRequestFilterSearch,
  aiRequestParams,
  aiRequestsHref,
  formatMicros,
  isAiRequestFiltered,
  parseAiRequestFilter,
  stepAiRequestsHref,
} from '../../../src/app/ai-request-filter.js';
import { routeFromState } from '../../../src/app/current-route.js';
import { sectionOf, titleFor } from '../../../src/app/page-title.js';
import { createConsoleRouter } from '../../../src/app/route-tree.js';
import { hrefFor, parseHash } from '../../../src/app/router.js';
import { parseSearch } from '../../../src/app/search.js';
import { aiGatewayEnabled } from '../../../src/hooks/use-profile.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

const query = (params: URLSearchParams) => AiRequestListQuery.safeParse(Object.fromEntries(params));

describe('REQ-419: AI request log filter', () => {
  it('REQ-419: a full filter round-trips through the URL and makes a query the api contract accepts', () => {
    const search = {
      route: 'support',
      connection: 'openrouter',
      model: 'gpt-4.1-mini',
      status: '429',
      fallback: 'yes',
      range: '24h',
      run: 'run_abc-1',
      step: '3',
      trace: 'tr_1',
    };
    const filter = parseAiRequestFilter(search);
    expect(filter).toEqual({
      route: 'support',
      connection: 'openrouter',
      model: 'gpt-4.1-mini',
      status: 429,
      fallback: true,
      range: '24h',
      run: 'run_abc-1',
      step: 3,
      trace: 'tr_1',
    });
    expect(aiRequestFilterSearch(filter)).toEqual(search);
    expect(isAiRequestFiltered(filter)).toBe(true);
    const params = aiRequestParams(filter, NOW);
    expect(params.toString()).toBe(
      'from=2026-12-04T12%3A00%3A00.000Z&route=support&connection=openrouter&model=gpt-4.1-mini' +
        '&status=429&fallback=true&trace_id=tr_1&run_id=run_abc-1&step_seq=3',
    );
    const parsed = query(params);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ fallback: true, status: 429, step_seq: 3 });
    expect(query(aiRequestParams({ ...filter, fallback: false }, NOW)).data?.fallback).toBe(false);
  });

  it('REQ-419: values the api would refuse are dropped, so a hand-edited link widens the list', () => {
    const filter = parseAiRequestFilter({
      route: 'x'.repeat(101),
      model: '',
      status: '99',
      fallback: 'maybe',
      range: '2d',
      run: 'wf_1',
      step: '2',
      trace: 't'.repeat(65),
    });
    expect(isAiRequestFiltered(filter)).toBe(false);
    expect(aiRequestParams(filter, NOW).toString()).toBe('');
    for (const status of ['600', '1e2', '42', ' 200', '0200'])
      expect(parseAiRequestFilter({ status }).status).toBeNull();
    expect(parseAiRequestFilter({ status: '100' }).status).toBe(100);
    expect(parseAiRequestFilter({ status: '599' }).status).toBe(599);
    // A step needs its run: the api answers 400 to step_seq alone.
    expect(parseAiRequestFilter({ step: '2' }).step).toBeNull();
    expect(parseAiRequestFilter({ run: 'run_1', step: '0' }).step).toBeNull();
    expect(query(aiRequestParams(parseAiRequestFilter({ step: '2' }), NOW)).success).toBe(true);
  });

  it('REQ-419: cost in micro-dollars reads as dollars without losing digits', () => {
    expect(formatMicros('0')).toBe('$0.00');
    expect(formatMicros('1234')).toBe('$0.001234');
    expect(formatMicros('2500000')).toBe('$2.50');
    expect(formatMicros('000120')).toBe('$0.00012');
    expect(formatMicros('90071992547409931')).toBe('$90071992547.409931');
  });

  it('REQ-419: the log link for a step round-trips through the filter parser to its run and step', () => {
    expect(aiRequestsHref(NO_AI_REQUEST_FILTER)).toBe(hrefFor({ name: 'ai_requests' }));
    const href = stepAiRequestsHref('run_abc-1', 3);
    expect(href).toBe('#/ai/requests?run=run_abc-1&step=3');
    expect(parseHash(href)).toEqual({ name: 'ai_requests' });
    const filter = parseAiRequestFilter(parseSearch(href.slice(href.indexOf('?'))));
    expect(filter).toEqual({ ...NO_AI_REQUEST_FILTER, run: 'run_abc-1', step: 3 });
    expect(aiRequestParams(filter, NOW).toString()).toBe('run_id=run_abc-1&step_seq=3');
  });

  it('REQ-419: #/ai/requests is a route of its own with a title and a nav section', () => {
    const route = { name: 'ai_requests' } as const;
    expect(hrefFor(route)).toBe('#/ai/requests');
    for (const hash of ['#/ai/requests', '#/ai/requests?route=support&step=2', '#/ai', '#/ai/x']) {
      const router = createConsoleRouter(
        createMemoryHistory({ initialEntries: [hash.replace(/^#/, '')] }),
      );
      expect(routeFromState(router.state)).toEqual(parseHash(hash));
    }
    expect(parseHash('#/ai/requests')).toEqual(route);
    expect(parseHash('#/ai').name).toBe('not_found');
    expect(titleFor(route)).toBe('AI requests · Relay');
    expect(sectionOf(route)).toBe('ai');
  });

  it('REQ-419: the log is on only under production with RELAY_AI_GATEWAY on', () => {
    const boot = (profile: 'graded' | 'production', value: boolean) => ({
      profile,
      flags: [
        {
          name: 'RELAY_AI_GATEWAY' as const,
          value,
          source: 'env' as const,
          graded: 'forced_off' as const,
          description: 'gateway',
        },
      ],
    });
    expect(aiGatewayEnabled(boot('production', true))).toBe(true);
    expect(aiGatewayEnabled(boot('production', false))).toBe(false);
    expect(aiGatewayEnabled(boot('graded', true))).toBe(false);
    expect(aiGatewayEnabled(undefined)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  idempotencyLabel,
  isIdempotencySupport,
  stepIdempotency,
  type IdempotencySupport,
} from '../../src/idempotency.js';

const none: ReadonlyMap<string, IdempotencySupport> = new Map();
const http = (url: unknown, headers?: unknown) => ({
  type: 'http_request',
  params: { method: 'POST', url, ...(headers === undefined ? {} : { headers }) },
});

describe('idempotency support badge (REQ-480)', () => {
  it('REQ-480: a step with no side effect gets no badge', () => {
    for (const type of ['ai_completion', 'condition', 'transform', 'approval', 'wait'])
      expect(stepIdempotency({ type, params: {} }, none)).toBeNull();
  });

  it('REQ-480: notify and order_action are honoured by their node type', () => {
    expect(stepIdempotency({ type: 'notify', params: {} }, none)).toEqual({
      support: 'honoured',
      source: 'node_type',
      by: 'notify',
    });
    expect(stepIdempotency({ type: 'order_action' }, none)).toEqual({
      support: 'honoured',
      source: 'node_type',
      by: 'order_action',
    });
  });

  it.each([
    ['https://api.stripe.com/v1/refunds', 'honoured', 'Stripe'],
    ['https://api.resend.com/emails', 'honoured', 'Resend'],
    ['https://slack.com/api/chat.postMessage', 'not_honoured', 'Slack'],
    ['https://hooks.slack.com/services/T0/B0/x', 'not_honoured', 'Slack'],
    ['https://API.Stripe.com/v1/refunds', 'honoured', 'Stripe'],
  ])('REQ-480: a literal %s uses the vendor preset', (url, support, by) => {
    expect(stepIdempotency(http(url), none)).toEqual({ support, source: 'vendor', by });
  });

  it.each([
    ['http://api.stripe.com/v1/refunds', 'plain http'],
    ['https://api.stripe.com:8443/v1/refunds', 'a non-default port'],
    ['https://api.stripe.com.evil.example/v1', 'a lookalike host'],
    ['https://eu.api.stripe.com/v1', 'a subdomain'],
    ['https://{{input.host}}/v1', 'a templated host'],
    ['https://api.stripe.com/v1/refunds/{{input.id}}', 'a template anywhere'],
    ['not a url', 'an unparseable url'],
    [42, 'a non-string url'],
  ])('REQ-480: %s (%s) gets no preset', (...[url]: [unknown, string]) => {
    expect(stepIdempotency(http(url), none)).toEqual({
      support: 'unknown',
      source: 'default',
      by: null,
    });
  });

  it('REQ-480: a connection in the headers decides by its declaration', () => {
    const declared = new Map<string, IdempotencySupport>([['billing', 'honoured']]);
    expect(
      stepIdempotency(
        http('https://billing.example/v1', { Authorization: { $connection: 'billing' } }),
        declared,
      ),
    ).toEqual({ support: 'honoured', source: 'connection', by: 'billing' });
  });

  it('REQ-480: an undeclared or unlisted connection is unknown, never sent once', () => {
    expect(
      stepIdempotency(
        http('https://crm.example/v1', { Authorization: { $connection: 'crm' } }),
        none,
      ),
    ).toEqual({ support: 'unknown', source: 'connection', by: 'crm' });
  });

  it('REQ-480: with two connections the weaker claim stands', () => {
    const declared = new Map<string, IdempotencySupport>([
      ['a', 'honoured'],
      ['b', 'not_honoured'],
      ['c', 'unknown'],
    ]);
    const step = (h: Record<string, unknown>) => http('https://x.example', h);
    expect(
      stepIdempotency(step({ A: { $connection: 'a' }, B: { $connection: 'b' } }), declared),
    ).toEqual({ support: 'not_honoured', source: 'connection', by: 'b' });
    expect(
      stepIdempotency(step({ A: { $connection: 'a' }, C: { $connection: 'c' } }), declared),
    ).toEqual({ support: 'unknown', source: 'connection', by: 'c' });
  });

  it('REQ-480: a vendor preset wins over a connection on the same step', () => {
    const declared = new Map<string, IdempotencySupport>([['stripe', 'unknown']]);
    expect(
      stepIdempotency(
        http('https://api.stripe.com/v1/refunds', { Authorization: { $connection: 'stripe' } }),
        declared,
      ),
    ).toEqual({ support: 'honoured', source: 'vendor', by: 'Stripe' });
  });

  it('REQ-480: plain header values and missing params fall back to unknown', () => {
    expect(stepIdempotency(http('https://x.example', { 'X-Trace': 'abc' }), none)).toEqual({
      support: 'unknown',
      source: 'default',
      by: null,
    });
    expect(stepIdempotency({ type: 'http_request' }, none)?.support).toBe('unknown');
  });

  it('REQ-480: only honoured reads as sent once', () => {
    expect(idempotencyLabel('honoured')).toBe('Sent once');
    expect(idempotencyLabel('not_honoured')).not.toMatch(/once/i);
    expect(idempotencyLabel('unknown')).not.toMatch(/once/i);
    expect(isIdempotencySupport('honoured')).toBe(true);
    expect(isIdempotencySupport('yes')).toBe(false);
  });
});

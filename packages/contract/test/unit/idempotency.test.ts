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
    for (const type of ['ai', 'condition', 'approval', 'delay', 'transform'])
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

  describe('call_operation (REQ-494)', () => {
    const op = (method: string, auth?: Record<string, unknown>) => ({
      type: 'call_operation',
      params: {
        integration: 'Pay',
        version: 1,
        operation: 'create',
        method,
        ...(auth ? { auth } : {}),
      },
    });

    it('REQ-494: a read method sends no key, so it gets no badge', () => {
      for (const method of ['GET', 'HEAD', 'OPTIONS'])
        expect(
          stepIdempotency({ ...op(method), server: 'https://api.stripe.com/v1' }, none),
        ).toBeNull();
    });

    it("REQ-494: the pinned operation's server, not any url param, decides the vendor preset", () => {
      expect(stepIdempotency({ ...op('POST'), server: 'https://api.stripe.com/v1' }, none)).toEqual(
        {
          support: 'honoured',
          source: 'vendor',
          by: 'Stripe',
        },
      );
      const withUrl = {
        type: 'call_operation',
        params: { ...op('POST').params, url: 'https://api.stripe.com' },
      };
      expect(stepIdempotency(withUrl, none)).toEqual({
        support: 'unknown',
        source: 'default',
        by: null,
      });
    });

    it('REQ-494: without a preset, the auth connections decide, the weakest first', () => {
      const declared = new Map<string, IdempotencySupport>([
        ['pay', 'honoured'],
        ['legacy', 'not_honoured'],
      ]);
      expect(
        stepIdempotency(
          {
            ...op('POST', { Authorization: { $connection: 'pay' } }),
            server: 'https://pay.example.test',
          },
          declared,
        ),
      ).toEqual({ support: 'honoured', source: 'connection', by: 'pay' });
      expect(
        stepIdempotency(
          op('PATCH', {
            Authorization: { $connection: 'pay' },
            'X-Key': { $connection: 'legacy' },
          }),
          declared,
        ),
      ).toEqual({ support: 'not_honoured', source: 'connection', by: 'legacy' });
      // A connection in `header` is not a credential there, so it never counts.
      expect(
        stepIdempotency(
          {
            type: 'call_operation',
            params: { method: 'POST', header: { A: { $connection: 'pay' } } },
          },
          declared,
        ),
      ).toEqual({ support: 'unknown', source: 'default', by: null });
    });
  });
});

describe('first-party step badges (REQ-487)', () => {
  it('REQ-487: Slack messages and Sheets rows may repeat, whatever their connection declares', () => {
    const declared: ReadonlyMap<string, IdempotencySupport> = new Map([['bot', 'honoured']]);
    const auth = { authorization: { $connection: 'bot' } };
    expect(stepIdempotency({ type: 'slack_message', params: { auth } }, declared)).toEqual({
      support: 'not_honoured',
      source: 'vendor',
      by: 'Slack',
    });
    expect(stepIdempotency({ type: 'sheets_append_row', params: { auth } }, declared)).toEqual({
      support: 'not_honoured',
      source: 'vendor',
      by: 'Google Sheets',
    });
  });
});

describe('Airtable badge (REQ-473)', () => {
  it('REQ-473: an Airtable record may repeat, whatever its connection declares', () => {
    const declared: ReadonlyMap<string, IdempotencySupport> = new Map([['pat', 'honoured']]);
    expect(
      stepIdempotency(
        {
          type: 'airtable_create_record',
          params: { auth: { authorization: { $connection: 'pat' } } },
        },
        declared,
      ),
    ).toEqual({ support: 'not_honoured', source: 'vendor', by: 'Airtable' });
  });
});

describe('Notion badge (REQ-473)', () => {
  it('REQ-473: a Notion page may repeat, whatever its connection declares', () => {
    const declared: ReadonlyMap<string, IdempotencySupport> = new Map([['n', 'honoured']]);
    expect(
      stepIdempotency(
        { type: 'notion_create_page', params: { auth: { authorization: { $connection: 'n' } } } },
        declared,
      ),
    ).toEqual({ support: 'not_honoured', source: 'vendor', by: 'Notion' });
  });
});

describe('Airtable find and update badges (REQ-473)', () => {
  it('REQ-473: a find is a read with no badge, and an update says what Airtable keeps', () => {
    const auth = { authorization: { $connection: 'pat' } };
    expect(
      stepIdempotency({ type: 'airtable_find_records', params: { auth } }, new Map()),
    ).toBeNull();
    expect(
      stepIdempotency({ type: 'airtable_update_record', params: { auth } }, new Map()),
    ).toEqual({
      support: 'not_honoured',
      source: 'vendor',
      by: 'Airtable',
    });
  });
});

describe('Notion query and update badges (REQ-473)', () => {
  it('REQ-473: a query is a read with no badge, and an update says what Notion keeps', () => {
    const auth = { authorization: { $connection: 'notion' } };
    expect(stepIdempotency({ type: 'notion_query_pages', params: { auth } }, new Map())).toBeNull();
    expect(stepIdempotency({ type: 'notion_update_page', params: { auth } }, new Map())).toEqual({
      support: 'not_honoured',
      source: 'vendor',
      by: 'Notion',
    });
  });
});

describe('Sheets find and update badges (REQ-473)', () => {
  it('REQ-473: a find is a read with no badge, and an update says what Sheets keeps', () => {
    const auth = { authorization: { $connection: 'sheets' } };
    expect(stepIdempotency({ type: 'sheets_find_rows', params: { auth } }, new Map())).toBeNull();
    expect(stepIdempotency({ type: 'sheets_update_row', params: { auth } }, new Map())).toEqual({
      support: 'not_honoured',
      source: 'vendor',
      by: 'Google Sheets',
    });
  });
});

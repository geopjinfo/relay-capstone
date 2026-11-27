import { describe, expect, it } from 'vitest';
import { plannedNode } from '../../support/plan.js';

describe('URL encoding of templated values (D-059)', () => {
  it('order_action always encodes order_id as one path segment', () => {
    const step = plannedNode(
      { type: 'order_action', params: { action: 'refund', order_id: '{{trigger.body.order_id}}' } },
      { order_id: 'ord_1/../../admin' },
    );
    expect(step.input['order_id']).toBe('ord_1%2F..%2F..%2Fadmin');
  });

  it('http_request leaves a literal URL and a templated host alone', () => {
    const literal = plannedNode({
      type: 'http_request',
      params: { method: 'GET', url: 'http://localhost:9210/orders/ord_2001?x=a b' },
    });
    expect(literal.input['url']).toBe('http://localhost:9210/orders/ord_2001?x=a b');
    const host = plannedNode(
      { type: 'http_request', params: { method: 'GET', url: 'http://{{trigger.body.host}}/x' } },
      { host: 'localhost:9210' },
    );
    expect(host.input['url']).toBe('http://localhost:9210/x');
  });

  it('only URL params are encoded; a notify message keeps its text', () => {
    const step = plannedNode(
      { type: 'notify', params: { channel: 'chat', to: '#x', message: '{{trigger.body.m}}' } },
      { m: 'a/b?c&d' },
    );
    expect(step.input['message']).toBe('a/b?c&d');
  });
});

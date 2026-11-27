import { describe, expect, it } from 'vitest';
import type { GateRow } from '../../../src/gate/gate.js';
import { plannedNode } from '../../support/plan.js';

// order_action needs an approved gate before it plans (D-021); these tests are about encoding.
const approved: GateRow = {
  approvalId: 'apr_1',
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 0,
  status: 'approved',
};

describe('URL encoding of templated values (D-059)', () => {
  it('REQ-018: order_action encodes a templated order_id as one path segment', () => {
    const step = plannedNode(
      { type: 'order_action', params: { action: 'refund', order_id: '{{trigger.body.order_id}}' } },
      { order_id: 'ord_1/../../admin' },
      approved,
    );
    expect(step.input['order_id']).toBe('ord_1%2F..%2F..%2Fadmin');
  });

  it('REQ-018: http_request leaves a literal URL and a templated host alone', () => {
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

  it("REQ-018: a value at the end of the authority is the author's and stays raw (D-059 boundary)", () => {
    const step = plannedNode(
      { type: 'http_request', params: { method: 'GET', url: 'http://w:9210{{trigger.body.p}}' } },
      { p: '/orders/a?b' },
    );
    expect(step.input['url']).toBe('http://w:9210/orders/a?b');
  });

  it('REQ-018: a lone surrogate in a URL value fails the step instead of throwing', () => {
    for (const node of [
      { type: 'order_action', params: { action: 'refund', order_id: '{{trigger.body.v}}' } },
      { type: 'http_request', params: { method: 'GET', url: 'http://w/o/{{trigger.body.v}}' } },
    ]) {
      const step = plannedNode(node, { v: '\ud800' }, approved);
      expect(step.result).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'template_unresolved' },
      });
    }
  });

  it('REQ-018: a substituted . or .. fails the step, since URL parsing would drop a path segment', () => {
    for (const v of ['.', '..']) {
      for (const node of [
        { type: 'order_action', params: { action: 'refund', order_id: '{{trigger.body.v}}' } },
        {
          type: 'http_request',
          params: { method: 'POST', url: 'http://w/orders/{{trigger.body.v}}/cancel', body: {} },
        },
      ]) {
        expect(plannedNode(node, { v }, approved).result).toMatchObject({
          kind: 'failed',
          error: { code: 'template_unresolved' },
        });
      }
    }
    // Dots inside a longer value are one ordinary segment.
    const ok = plannedNode(
      { type: 'http_request', params: { method: 'GET', url: 'http://w/f/{{trigger.body.v}}' } },
      { v: '..a.json' },
    );
    expect(ok.input['url']).toBe('http://w/f/..a.json');
  });

  it('REQ-018: only URL params are encoded; a notify message keeps its text', () => {
    const step = plannedNode(
      { type: 'notify', params: { channel: 'chat', to: '#x', message: '{{trigger.body.m}}' } },
      { m: 'a/b?c&d' },
    );
    expect(step.input['message']).toBe('a/b?c&d');
  });
});

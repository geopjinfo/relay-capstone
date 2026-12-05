import { describe, expect, it } from 'vitest';
import type { OutboundRequest, SideEffectClient } from '@relay/engine';
import { withOrderActionCredential } from '../../../src/services/order-action-credential.js';

// REQ-545: the worker's order_action client presents ORDER_ACTION_TOKEN to the mock world, and
// nothing else does.

function recorder(): { client: SideEffectClient; sent: OutboundRequest[] } {
  const sent: OutboundRequest[] = [];
  return {
    sent,
    client: {
      send(request) {
        sent.push(request);
        return Promise.resolve({ status: 200, body: {}, replayed: false });
      },
    },
  };
}

const TOKEN = 'order-action-token-'.padEnd(40, 'z');
const BASE = 'http://trustdesk:8095';
const signal = new AbortController().signal;

describe('order_action credential', () => {
  it('REQ-545: adds the bearer credential to a call to the mock world, keeping the rest', async () => {
    const { client, sent } = recorder();
    const wrapped = withOrderActionCredential(client, { token: TOKEN, baseUrl: BASE });
    await wrapped.send(
      {
        method: 'POST',
        url: `${BASE}/orders/ord_5001/refund`,
        headers: { 'x-other': '1' },
        body: {},
        idempotencyKey: 'run_1:9',
      },
      signal,
    );
    expect(sent).toEqual([
      {
        method: 'POST',
        url: `${BASE}/orders/ord_5001/refund`,
        headers: { 'x-other': '1', authorization: `Bearer ${TOKEN}` },
        body: {},
        idempotencyKey: 'run_1:9',
      },
    ]);
  });

  it('REQ-545: a request to any other origin goes out without the credential', async () => {
    const { client, sent } = recorder();
    const wrapped = withOrderActionCredential(client, { token: TOKEN, baseUrl: BASE });
    for (const url of [
      'http://trustdesk:8096/orders/ord_5001/refund',
      'https://trustdesk:8095/orders/ord_5001/refund',
      'http://trustdesk.evil:8095/orders/ord_5001/refund',
    ]) {
      await wrapped.send({ method: 'POST', url, headers: {} }, signal);
    }
    expect(sent.map((r) => r.headers)).toEqual([{}, {}, {}]);
  });

  it('REQ-545: no token leaves the client as it was', () => {
    const { client } = recorder();
    expect(withOrderActionCredential(client, { token: null, baseUrl: BASE })).toBe(client);
  });
});

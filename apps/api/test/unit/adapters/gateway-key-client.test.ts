import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';

const WS = 'ws_keys';
const KEY_ID = `ext_${randomUUID()}`;
const ADMIN_URL = 'https://gateway.example.com';
const INPUT = {
  label: 'Support bot',
  routes: ['openai-main/gpt-6-luna'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
};
const base = { headers: {}, tooLarge: false, unparsedJson: false };

function setup() {
  const adminToken = randomUUID();
  const gateway = createGatewayAdmin({ adminUrl: ADMIN_URL, adminToken, timeoutMs: 300 });
  const exchange = vi.spyOn(clients, 'exchange');
  const answer = (status: number, body: unknown, over: Partial<typeof base> = {}) =>
    exchange.mockResolvedValueOnce({ ...base, ...over, status, body });
  return { adminToken, gateway, exchange, answer };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gateway key client (REQ-423 part two)', () => {
  it('REQ-423: calls the workspace path with the admin token, and expects 201 for a mint and 200 otherwise', async () => {
    const { adminToken, gateway, exchange, answer } = setup();
    answer(201, { minted: true });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'ok',
      body: { minted: true },
    });
    expect(exchange).toHaveBeenLastCalledWith(
      {
        method: 'POST',
        url: `${ADMIN_URL}/admin/workspaces/${WS}/gateway-keys`,
        headers: { authorization: `Bearer ${adminToken}` },
        json: INPUT,
      },
      expect.objectContaining({ timeoutMs: 300 }),
    );
    // A 200 to a mint is not the mint the gateway promises.
    answer(200, { minted: true });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'unavailable',
      reason: 'status_200',
    });
    answer(200, { keys: [] });
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'ok',
      body: { keys: [] },
    });
    expect(exchange.mock.lastCall?.[0]).toMatchObject({ method: 'GET' });
    answer(201, { keys: [] });
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'status_201',
    });
    answer(200, { revoked: true });
    expect(await gateway.gatewayKey(WS, { operation: 'revoke', keyId: KEY_ID })).toEqual({
      kind: 'ok',
      body: { revoked: true },
    });
    expect(exchange.mock.lastCall?.[0]).toMatchObject({
      method: 'POST',
      url: `${ADMIN_URL}/admin/workspaces/${WS}/gateway-keys/${KEY_ID}/revoke`,
    });
  });

  it("REQ-423: only the gateway's own not_found is a missing key; a bare 404 is a misconfigured gateway", async () => {
    const { gateway, answer } = setup();
    answer(404, { error: { code: 'not_found', message: 'no such key' } });
    expect(await gateway.gatewayKey(WS, { operation: 'revoke', keyId: KEY_ID })).toEqual({
      kind: 'not_found',
    });
    answer(404, 'Not Found');
    expect(await gateway.gatewayKey(WS, { operation: 'revoke', keyId: KEY_ID })).toEqual({
      kind: 'unavailable',
      reason: 'status_404',
    });
    answer(404, { error: { code: 'not_found', message: 'x' } });
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'status_404',
    });
  });

  it('REQ-423: refusals map to their kinds', async () => {
    const { gateway, answer } = setup();
    answer(400, { error: { code: 'unknown_route', message: 'x' } });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'unknown_route',
    });
    answer(400, { error: { code: 'invalid_request', message: 'x' } });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'refused',
    });
    answer(409, { error: { code: 'key_limit_reached', message: 'x' } });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'key_limit',
    });
    answer(409, { error: { code: 'something_else', message: 'x' } });
    expect(await gateway.gatewayKey(WS, { operation: 'mint', input: INPUT })).toEqual({
      kind: 'unavailable',
      reason: 'status_409',
    });
  });

  it('REQ-423: a timeout, an oversized or unparsed answer is unavailable, never a guess', async () => {
    const { gateway, exchange, answer } = setup();
    exchange.mockRejectedValueOnce(new UpstreamError('upstream_timeout', 'transient', 'timed out'));
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'upstream_timeout',
    });
    answer(200, null, { tooLarge: true });
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'response_too_large',
    });
    answer(200, null, { unparsedJson: true });
    expect(await gateway.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'unparsed_json',
    });
  });

  it('REQ-423: a programming error inside the call is thrown with its cause, not hidden as unreachable', async () => {
    const { gateway, exchange } = setup();
    const bug = new TypeError('cannot read properties of undefined');
    exchange.mockRejectedValueOnce(bug);
    const failure = gateway.gatewayKey(WS, { operation: 'list' });
    await expect(failure).rejects.toThrow('gateway key request failed');
    await expect(failure).rejects.toMatchObject({ cause: bug });
  });

  it('REQ-423: a plain-http admin url is refused before any call', async () => {
    const { adminToken, exchange } = setup();
    const plain = createGatewayAdmin({
      adminUrl: 'http://gateway.example.com',
      adminToken,
      timeoutMs: 300,
    });
    expect(await plain.gatewayKey(WS, { operation: 'list' })).toEqual({
      kind: 'unavailable',
      reason: 'insecure_admin_transport',
    });
    expect(exchange).not.toHaveBeenCalled();
  });
});

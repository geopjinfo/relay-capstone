import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { describe, expect, it, vi } from 'vitest';
import { createGatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';

describe('gateway run key client (REQ-416 part two)', () => {
  it("REQ-416: mints at the gateway's run key route and passes on only a key for the workspace asked for", async () => {
    const workspaceId = 'ws_keys';
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const answer = (status: number, body: unknown) =>
      exchange.mockResolvedValueOnce({ ...response, status, body });
    const key = `prk_${'b'.repeat(43)}`;
    try {
      answer(200, { keyId: `run:${workspaceId}`, key });
      expect(await gateway.mintRunKey(workspaceId)).toEqual({
        kind: 'ok',
        keyId: `run:${workspaceId}`,
        key,
      });
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'POST',
          url: `${adminUrl}/admin/workspaces/${workspaceId}/run-key`,
          headers: { authorization: `Bearer ${adminToken}` },
        },
        expect.objectContaining({ timeoutMs: 300 }),
      );

      answer(409, { error: { code: 'run_key_taken', message: 'x' } });
      expect(await gateway.mintRunKey(workspaceId)).toEqual({ kind: 'taken' });
      answer(200, { keyId: 'run:ws_other', key });
      expect(await gateway.mintRunKey(workspaceId)).toEqual({
        kind: 'unavailable',
        reason: 'unexpected_key_id',
      });
      answer(200, { keyId: `run:${workspaceId}`, key: 'sk-not-a-run-key' });
      expect(await gateway.mintRunKey(workspaceId)).toEqual({
        kind: 'unavailable',
        reason: 'unexpected_shape',
      });
      answer(500, { error: { code: 'internal', message: adminToken } });
      expect(await gateway.mintRunKey(workspaceId)).toEqual({
        kind: 'unavailable',
        reason: 'status_500',
      });
      exchange.mockRejectedValueOnce(
        new UpstreamError('upstream_timeout', 'transient', 'timed out'),
      );
      expect(await gateway.mintRunKey(workspaceId)).toEqual({
        kind: 'unavailable',
        reason: 'upstream_timeout',
      });

      const plain = createGatewayAdmin({
        adminUrl: 'http://gateway.example.com',
        adminToken,
        timeoutMs: 300,
      });
      const calls = exchange.mock.calls.length;
      expect(await plain.mintRunKey(workspaceId)).toEqual({
        kind: 'unavailable',
        reason: 'insecure_admin_transport',
      });
      expect(exchange.mock.calls.length).toBe(calls);
    } finally {
      exchange.mockRestore();
    }
  });
});

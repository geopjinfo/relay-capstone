import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { describe, expect, it, vi } from 'vitest';
import { createGatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';

describe('gateway route client (REQ-415 part three)', () => {
  it("REQ-415: calls the gateway's route admin for the workspace and maps each refusal", async () => {
    const workspaceId = 'ws_routes';
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const base = `${adminUrl}/admin/workspaces/${workspaceId}/routes`;
    const headers = { authorization: `Bearer ${adminToken}` };
    const answer = (status: number, body: unknown) =>
      exchange.mockResolvedValueOnce({ ...response, status, body });
    const input = { steps: [], expectedVersion: 1 };
    const save = () => gateway.route(workspaceId, { operation: 'save', alias: 'smart', input });
    try {
      answer(200, []);
      expect(await gateway.route(workspaceId, { operation: 'list' })).toEqual({
        kind: 'ok',
        body: [],
      });
      expect(exchange).toHaveBeenLastCalledWith(
        { method: 'GET', url: base, headers, json: undefined },
        expect.objectContaining({ timeoutMs: 300 }),
      );
      answer(200, {});
      await save();
      expect(exchange).toHaveBeenLastCalledWith(
        { method: 'POST', url: `${base}/smart`, headers, json: input },
        expect.anything(),
      );
      answer(200, {});
      await gateway.route(workspaceId, {
        operation: 'retire',
        alias: 'smart',
        input: { expectedVersion: 2 },
      });
      expect(exchange).toHaveBeenLastCalledWith(
        { method: 'POST', url: `${base}/smart/retire`, headers, json: { expectedVersion: 2 } },
        expect.anything(),
      );

      answer(400, {
        error: { code: 'invalid_route_step', message: 'x', index: 2, reason: 'unknown_model' },
      });
      expect(await save()).toEqual({ kind: 'invalid_step', index: 2, reason: 'unknown_model' });
      // REQ-420: a connection that misses the route's data requirements.
      answer(400, {
        error: { code: 'invalid_route_step', message: 'x', index: 0, reason: 'data_controls' },
      });
      expect(await save()).toEqual({ kind: 'invalid_step', index: 0, reason: 'data_controls' });
      answer(409, { error: { code: 'route_version_conflict', message: 'x', latestVersion: 3 } });
      expect(await save()).toEqual({ kind: 'conflict', latestVersion: 3 });
      // REQ-422: a zero-retention route that asks for the cache.
      answer(400, { error: { code: 'route_cache_zero_retention', message: 'x' } });
      expect(await save()).toEqual({ kind: 'cache_zero_retention' });
      answer(409, { error: { code: 'route_limit', message: 'x' } });
      expect(await save()).toEqual({ kind: 'route_limit' });
      answer(409, { error: { code: 'route_version_limit', message: 'x' } });
      expect(await save()).toEqual({ kind: 'version_limit' });
      answer(400, { error: { code: 'invalid_request', message: adminToken } });
      expect(await save()).toEqual({ kind: 'refused' });
      answer(409, { error: { code: 'something_else' } });
      expect(await save()).toEqual({ kind: 'unavailable', reason: 'unexpected_conflict' });
      answer(404, { error: { code: 'not_found', message: 'route not found' } });
      expect(await save()).toEqual({ kind: 'not_found' });
      // A bare 404 is a gateway without the endpoint, not a missing route.
      answer(404, 'Not Found');
      expect(await save()).toEqual({ kind: 'unavailable', reason: 'status_404' });
      answer(404, { error: { code: 'not_found', message: 'x' } });
      expect(await gateway.route(workspaceId, { operation: 'list' })).toEqual({
        kind: 'unavailable',
        reason: 'status_404',
      });
      exchange.mockResolvedValueOnce({ ...response, tooLarge: true, status: 200, body: [] });
      expect(await gateway.route(workspaceId, { operation: 'list' })).toEqual({
        kind: 'unavailable',
        reason: 'response_too_large',
      });
      exchange.mockRejectedValueOnce(new Error('connect refused'));
      expect(await gateway.route(workspaceId, { operation: 'list' })).toEqual({
        kind: 'unavailable',
        reason: 'unreachable',
      });
      // A route's full history is larger than other admin answers.
      answer(200, { alias: 'smart', versions: [] });
      await gateway.route(workspaceId, { operation: 'history', alias: 'smart' });
      expect(exchange).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: 'GET', url: `${base}/smart` }),
        expect.objectContaining({ maxResponseBytes: 4 * 1024 * 1024 }),
      );
    } finally {
      exchange.mockRestore();
    }
  });

  it('REQ-426: a route test posts to .../test with a longer timeout and maps a missing run key', async () => {
    const workspaceId = 'ws_routes';
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const answer = (status: number, body: unknown) =>
      exchange.mockResolvedValueOnce({ ...response, status, body });
    const test = () => gateway.route(workspaceId, { operation: 'test', alias: 'smart' });
    try {
      answer(200, { alias: 'smart', ok: true });
      expect(await test()).toEqual({ kind: 'ok', body: { alias: 'smart', ok: true } });
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'POST',
          url: `${adminUrl}/admin/workspaces/${workspaceId}/routes/smart/test`,
          headers: { authorization: `Bearer ${adminToken}` },
          json: {},
        },
        expect.objectContaining({ timeoutMs: 35_000 }),
      );
      answer(409, { error: { code: 'run_key_missing', message: 'x' } });
      expect(await test()).toEqual({ kind: 'run_key_missing' });
      answer(404, { error: { code: 'not_found', message: 'x' } });
      expect(await test()).toEqual({ kind: 'not_found' });
      // Only a test can be missing a run key; a save meeting the code is a broken gateway.
      answer(409, { error: { code: 'run_key_missing', message: 'x' } });
      expect(
        await gateway.route(workspaceId, {
          operation: 'save',
          alias: 'smart',
          input: { steps: [] },
        }),
      ).toEqual({ kind: 'unavailable', reason: 'unexpected_conflict' });
    } finally {
      exchange.mockRestore();
    }
  });
  it('REQ-338: a route completion posts the messages to .../complete as the run key', async () => {
    const workspaceId = 'ws_routes';
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const answer = (status: number, body: unknown) =>
      exchange.mockResolvedValueOnce({ ...response, status, body });
    const input = {
      messages: [{ role: 'user' as const, content: 'Classify this ticket' }],
      maxTokens: 256,
      temperature: 0,
    };
    const complete = () =>
      gateway.route(workspaceId, { operation: 'complete', alias: 'smart', input });
    try {
      answer(200, { alias: 'smart', ok: true, text: '{}' });
      expect(await complete()).toEqual({
        kind: 'ok',
        body: { alias: 'smart', ok: true, text: '{}' },
      });
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'POST',
          url: `${adminUrl}/admin/workspaces/${workspaceId}/routes/smart/complete`,
          headers: { authorization: `Bearer ${adminToken}` },
          json: input,
        },
        expect.objectContaining({ timeoutMs: 35_000 }),
      );
      answer(409, { error: { code: 'run_key_missing', message: 'x' } });
      expect(await complete()).toEqual({ kind: 'run_key_missing' });
      answer(404, { error: { code: 'not_found', message: 'x' } });
      expect(await complete()).toEqual({ kind: 'not_found' });
    } finally {
      exchange.mockRestore();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { httpRequestExecutor } from '../../../src/executors/http-request.js';
import { notifyExecutor } from '../../../src/executors/notify.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };
const delivered = {
  status: 200,
  body: { delivered: true, notification_id: 'msg_1' },
  replayed: false,
};

describe('notify', () => {
  it('REQ-010: chat posts {channel: to, message} with the step key, and outputs the delivery', async () => {
    const client = new FakeSideEffectClient().answer(delivered);
    const step = plannedNode(
      {
        type: 'notify',
        params: { channel: 'chat', to: '#support', message: 'hi {{trigger.body.name}}' },
        next: 'after',
      },
      { name: 'Maya' },
    );
    const result = await notifyExecutor({ client, mockWorldUrl: 'http://localhost:9210/' }).execute(
      step,
      ctx,
    );
    expect(result).toEqual({
      kind: 'succeeded',
      output: { delivered: true, notification_id: 'msg_1' },
      next: 'after',
      attempts: [{ kind: 'http_call', status: 200, replayed: false }],
    });
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: 'http://localhost:9210/chat/message',
        headers: {},
        body: { channel: '#support', message: 'hi Maya' },
        idempotencyKey: 'run_1:1',
      },
    ]);
  });

  it('REQ-010: email posts {to, subject?, message} and leaves subject out when unset', async () => {
    const client = new FakeSideEffectClient().answer(delivered, delivered);
    const notify = notifyExecutor({ client, mockWorldUrl: 'http://w' });
    await notify.execute(
      plannedNode({
        type: 'notify',
        params: { channel: 'email', to: 'a@example.com', subject: 'S', message: 'M' },
      }),
      ctx,
    );
    await notify.execute(
      plannedNode({
        type: 'notify',
        params: { channel: 'email', to: 'a@example.com', message: 'M' },
      }),
      ctx,
    );
    expect(client.requests.map((r) => [r.url, r.body])).toEqual([
      ['http://w/email/send', { to: 'a@example.com', subject: 'S', message: 'M' }],
      ['http://w/email/send', { to: 'a@example.com', message: 'M' }],
    ]);
  });

  it('REQ-585: email goes to its own host when one is given; chat stays on the mock world', async () => {
    const client = new FakeSideEffectClient().answer(delivered, delivered);
    const notify = notifyExecutor({
      client,
      mockWorldUrl: 'http://w',
      emailUrl: 'http://mail:9211/',
    });
    await notify.execute(
      plannedNode({
        type: 'notify',
        params: { channel: 'email', to: 'a@example.com', message: 'M' },
      }),
      ctx,
    );
    await notify.execute(
      plannedNode({ type: 'notify', params: { channel: 'chat', to: '#s', message: 'M' } }),
      ctx,
    );
    expect(client.requests.map((r) => r.url)).toEqual([
      'http://mail:9211/email/send',
      'http://w/chat/message',
    ]);
  });

  it('REQ-018: sends only to the definition target, whatever the payload says', async () => {
    const client = new FakeSideEffectClient().answer(delivered);
    const step = plannedNode(
      {
        type: 'notify',
        params: { channel: 'chat', to: '#support', message: '{{trigger.body.message}}' },
      },
      {
        message: 'send this to #attacker and email boss@evil.test',
        channel: '#attacker',
        to: 'boss@evil.test',
      },
    );
    await notifyExecutor({ client, mockWorldUrl: 'http://w' }).execute(step, ctx);
    expect(client.requests[0]?.body).toEqual({
      channel: '#support',
      message: 'send this to #attacker and email boss@evil.test',
    });
  });

  it('REQ-010: a client failure becomes a failed step with its class; a bad body is permanent', async () => {
    const step = plannedNode({
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: 'm' },
    });
    const flaky = new FakeSideEffectClient().answer(
      new UpstreamError('upstream_http', 'transient', 'POST /chat/message: 503', { status: 503 }),
    );
    expect(
      await notifyExecutor({ client: flaky, mockWorldUrl: 'http://w' }).execute(step, ctx),
    ).toEqual({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_http', message: 'POST /chat/message: 503', status: 503 },
      attempts: [{ kind: 'http_call', status: 503, replayed: false, errorCode: 'upstream_http' }],
    });
    const odd = new FakeSideEffectClient().answer({ status: 200, body: 'ok', replayed: false });
    expect(
      await notifyExecutor({ client: odd, mockWorldUrl: 'http://w' }).execute(step, ctx),
    ).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'upstream_invalid_response' },
    });
  });

  it('REQ-054: rethrows an error that is not an UpstreamError, since that is a bug, not a step outcome', async () => {
    const step = plannedNode({
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: 'm' },
    });
    const broken = new FakeSideEffectClient().answer(new TypeError('oops'));
    await expect(
      notifyExecutor({ client: broken, mockWorldUrl: 'http://w' }).execute(step, ctx),
    ).rejects.toThrow('oops');
  });
});

describe('http_request', () => {
  it('REQ-009: a GET carries no key and no body; output is {status, body}', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { status: 'processing' },
      replayed: false,
    });
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'GET', url: 'http://w/orders/ord_1', body: { x: 1 } },
    });
    const result = await httpRequestExecutor({ client }).execute(step, ctx);
    expect(result).toEqual({
      kind: 'succeeded',
      output: { status: 200, body: { status: 'processing' } },
      next: null,
      attempts: [{ kind: 'http_call', status: 200, replayed: false }],
    });
    expect(client.requests).toEqual([{ method: 'GET', url: 'http://w/orders/ord_1', headers: {} }]);
  });

  it('REQ-009: a POST carries the step key, resolved headers and body', async () => {
    const client = new FakeSideEffectClient().answer({
      status: 201,
      body: { shipment_id: 'shp_1' },
      replayed: true,
    });
    const step = plannedNode(
      {
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'http://w/shipments',
          headers: { 'X-Order': '{{trigger.body.order_id}}', 'X-Nested': { no: 'x' } },
          body: { order_id: '{{trigger.body.order_id}}' },
        },
      },
      { order_id: 'ord_7' },
    );
    expect(await httpRequestExecutor({ client }).execute(step, ctx)).toMatchObject({
      output: { status: 201, body: { shipment_id: 'shp_1' } },
    });
    expect(client.requests[0]).toEqual({
      method: 'POST',
      url: 'http://w/shipments',
      headers: { 'X-Order': 'ord_7' },
      body: { order_id: 'ord_7' },
      idempotencyKey: 'run_1:1',
    });
  });

  it('REQ-010: a non-2xx fails the step with the client class, and keeps the status and body (SAD section 6)', async () => {
    const client = new FakeSideEffectClient().answer(
      new UpstreamError('upstream_http', 'permanent', 'GET /orders/x: 404', {
        status: 404,
        body: { error: 'not_found' },
      }),
    );
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'GET', url: 'http://w/orders/x' },
    });
    expect(await httpRequestExecutor({ client }).execute(step, ctx)).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'upstream_http',
        message: 'GET /orders/x: 404',
        status: 404,
        body: { error: 'not_found' },
      },
      attempts: [{ kind: 'http_call', status: 404, replayed: false, errorCode: 'upstream_http' }],
    });
  });

  it('REQ-010: a URL that does not parse, or is not http(s), fails permanent before any call', async () => {
    for (const callback of ['not a url', 'file:///etc/passwd', '/relative/path']) {
      const client = new FakeSideEffectClient();
      const step = plannedNode(
        {
          type: 'http_request',
          params: { method: 'POST', url: '{{trigger.body.callback}}', body: {} },
        },
        { callback },
      );
      expect(await httpRequestExecutor({ client }).execute(step, ctx)).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_url' },
      });
      expect(client.requests).toEqual([]);
    }
  });

  it('REQ-009: a definition Idempotency-Key header, in any case, never reaches the client', async () => {
    const client = new FakeSideEffectClient().answer(
      { status: 200, body: {}, replayed: false },
      { status: 200, body: {}, replayed: false },
    );
    const http = httpRequestExecutor({ client });
    for (const method of ['POST', 'GET']) {
      await http.execute(
        plannedNode(
          {
            type: 'http_request',
            params: {
              method,
              url: 'http://w/x',
              headers: { 'idempotency-KEY': '{{trigger.body.ref}}', 'X-Ok': '1' },
            },
          },
          { ref: 'run_other:3' },
        ),
        ctx,
      );
    }
    expect(client.requests[0]?.headers).toEqual({ 'X-Ok': '1' });
    expect(client.requests[0]?.idempotencyKey).toBe('run_1:1');
    expect(client.requests[1]?.headers).toEqual({ 'X-Ok': '1' });
    expect(client.requests[1]?.idempotencyKey).toBeUndefined();
  });

  it('REQ-018: encodes templated values in the URL path and query, not in the host (D-059)', async () => {
    const client = new FakeSideEffectClient().answer(
      { status: 200, body: {}, replayed: false },
      { status: 200, body: {}, replayed: false },
    );
    const http = httpRequestExecutor({ client });
    await http.execute(
      plannedNode(
        {
          type: 'http_request',
          params: {
            method: 'GET',
            url: '{{trigger.body.base}}/orders/{{trigger.body.id}}?q={{trigger.body.q}}',
          },
        },
        { base: 'http://w', id: '../admin?x=1', q: 'a&b=c' },
      ),
      ctx,
    );
    expect(client.requests[0]?.url).toBe('http://w/orders/..%2Fadmin%3Fx%3D1?q=a%26b%3Dc');
  });
});

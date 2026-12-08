import { describe, expect, it } from 'vitest';
import { sendFailure, sendFailureOnce } from '../../../src/executors/http-call.js';
import { httpRequestExecutor } from '../../../src/executors/http-request.js';
import { notifyExecutor } from '../../../src/executors/notify.js';
import { orderActionExecutor } from '../../../src/executors/order-action.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import type { GateRow } from '../../../src/gate/gate.js';
import type { StepResult } from '../../../src/types.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };
const world = 'http://localhost:9210';
const approved: GateRow = {
  approvalId: 'apr_1',
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 0,
  status: 'approved',
};

function attempts(result: StepResult): unknown {
  return result.kind === 'succeeded' || result.kind === 'failed' ? result.attempts : undefined;
}

const notify = () =>
  plannedNode({ type: 'notify', params: { channel: 'chat', to: '#s', message: 'm' } });
const post = () =>
  plannedNode({ type: 'http_request', params: { method: 'POST', url: `${world}/shipments` } });
const refund = () =>
  plannedNode(
    { type: 'order_action', params: { action: 'refund', order_id: 'ord_1' } },
    {},
    approved,
  );

describe('http_call attempt records', () => {
  it('REQ-051: a replayed send is recorded with its status and replayed: true, on every side-effect node', async () => {
    const delivered = { delivered: true, notification_id: 'n1' };
    const cases = [
      [notifyExecutor, notify, delivered],
      [httpRequestExecutor, post, { shipment_id: 's1' }],
      [orderActionExecutor, refund, { status: 'refunded', reference_id: 'r1' }],
    ] as const;
    for (const [make, step, body] of cases) {
      const client = new FakeSideEffectClient().answer({ status: 201, body, replayed: true });
      const result = await make({ client, mockWorldUrl: world }).execute(step(), ctx);
      expect(result.kind).toBe('succeeded');
      expect(attempts(result)).toEqual([{ kind: 'http_call', status: 201, replayed: true }]);
    }
  });

  it('REQ-051: a fresh send records replayed: false', async () => {
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const result = await httpRequestExecutor({ client }).execute(post(), ctx);
    expect(attempts(result)).toEqual([{ kind: 'http_call', status: 200, replayed: false }]);
  });

  it('REQ-051: a failed send records the upstream status, or null with no response, and the error code', async () => {
    const http = new FakeSideEffectClient().answer(
      new UpstreamError('upstream_http', 'transient', 'upstream answered 503', { status: 503 }),
      new UpstreamError('upstream_timeout', 'transient', 'timed out'),
    );
    const ex = httpRequestExecutor({ client: http });
    expect(attempts(await ex.execute(post(), ctx))).toEqual([
      { kind: 'http_call', status: 503, replayed: false, errorCode: 'upstream_http' },
    ]);
    expect(attempts(await ex.execute(post(), ctx))).toEqual([
      { kind: 'http_call', status: null, replayed: false, errorCode: 'upstream_timeout' },
    ]);
  });

  it('REQ-051: a 2xx the node cannot read records the send and the invalid-response code', async () => {
    const cases = [
      [notifyExecutor, notify],
      [orderActionExecutor, refund],
    ] as const;
    for (const [make, step] of cases) {
      const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: true });
      const result = await make({ client, mockWorldUrl: world }).execute(step(), ctx);
      expect(result).toMatchObject({
        kind: 'failed',
        error: { code: 'upstream_invalid_response' },
      });
      expect(attempts(result)).toEqual([
        { kind: 'http_call', status: 200, replayed: true, errorCode: 'upstream_invalid_response' },
      ]);
    }
  });

  it('REQ-051: a failed send is recorded on every side-effect node, keeping a 2xx replay the client could not use', async () => {
    const cases = [
      [notifyExecutor, notify],
      [httpRequestExecutor, post],
      [orderActionExecutor, refund],
    ] as const;
    for (const [make, step] of cases) {
      const client = new FakeSideEffectClient().answer(
        new UpstreamError('upstream_http', 'transient', 'answered 503', { status: 503 }),
        new UpstreamError('response_too_large', 'permanent', 'too big', {
          status: 200,
          replayed: true,
        }),
      );
      const ex = make({ client, mockWorldUrl: world });
      expect(attempts(await ex.execute(step(), ctx))).toEqual([
        { kind: 'http_call', status: 503, replayed: false, errorCode: 'upstream_http' },
      ]);
      expect(attempts(await ex.execute(step(), ctx))).toEqual([
        { kind: 'http_call', status: 200, replayed: true, errorCode: 'response_too_large' },
      ]);
    }
  });

  it('REQ-051: a request the client refused before sending has no record', async () => {
    const client = new FakeSideEffectClient().answer(
      new UpstreamError('invalid_request', 'permanent', 'invalid bad header header'),
    );
    const result = await httpRequestExecutor({ client }).execute(post(), ctx);
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'invalid_request' } });
    expect(attempts(result)).toBeUndefined();
  });

  it('REQ-268: a destination the SSRF guard blocked fails permanently with no record', async () => {
    const client = new FakeSideEffectClient().answer(
      new UpstreamError('destination_blocked', 'permanent', 'destination 10.0.0.5 is blocked'),
    );
    const result = await httpRequestExecutor({ client }).execute(post(), ctx);
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'destination_blocked' },
    });
    expect(attempts(result)).toBeUndefined();
  });

  it('REQ-051: a step refused before sending has no http_call record', async () => {
    const client = new FakeSideEffectClient();
    const bad = plannedNode({
      type: 'http_request',
      params: { method: 'POST', url: 'file:///etc/passwd' },
    });
    const result = await httpRequestExecutor({ client }).execute(bad, ctx);
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'invalid_url' } });
    expect(attempts(result)).toBeUndefined();
    expect(client.requests).toHaveLength(0);
  });

  it('REQ-051: an unsupported method is refused with no record', async () => {
    const client = new FakeSideEffectClient();
    const bad = plannedNode({
      type: 'http_request',
      params: { method: 'PATCH', url: `${world}/x` },
    });
    const result = await httpRequestExecutor({ client }).execute(bad, ctx);
    expect(result).toMatchObject({ kind: 'failed' });
    expect(attempts(result)).toBeUndefined();
    expect(client.requests).toHaveLength(0);
  });
});

describe('signed http_request (REQ-465)', () => {
  const signing = {
    header: 'X-Signature',
    algorithm: 'sha256',
    encoding: 'hex',
    key: 'sign-key',
  } as const;

  it('REQ-465: sends the exact bytes it signed, and the signature replaces any same-named header', async () => {
    const { createHmac } = await import('node:crypto');
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const step = plannedNode({
      type: 'http_request',
      params: {
        method: 'POST',
        url: `${world}/hooks`,
        headers: { 'x-signature': 'chosen-by-author', 'X-Other': 'kept' },
        body: { b: [1, 'two'], a: null },
      },
    });
    const result = await httpRequestExecutor({ client }).execute(step, { ...ctx, signing });
    expect(result.kind).toBe('succeeded');
    const [sent] = client.requests;
    const raw = '{"b":[1,"two"],"a":null}';
    expect(sent?.rawBody).toBe(raw);
    expect(sent?.body).toBeUndefined();
    expect(sent?.headers).toEqual({
      'X-Other': 'kept',
      'X-Signature': createHmac('sha256', 'sign-key').update(raw).digest('hex'),
    });
  });

  it('REQ-465: a GET signs the empty body and sends none', async () => {
    const { createHmac } = await import('node:crypto');
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'GET', url: `${world}/items` },
    });
    await httpRequestExecutor({ client }).execute(step, { ...ctx, signing });
    const [sent] = client.requests;
    expect(sent?.rawBody).toBeUndefined();
    expect(sent?.body).toBeUndefined();
    expect(sent?.headers['X-Signature']).toBe(
      createHmac('sha256', 'sign-key').update('').digest('hex'),
    );
  });

  it('REQ-465: without a signing key the request is unchanged', async () => {
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'POST', url: `${world}/x`, headers: { A: '1' }, body: { k: 'v' } },
    });
    await httpRequestExecutor({ client }).execute(step, ctx);
    expect(client.requests[0]).toEqual({
      method: 'POST',
      url: `${world}/x`,
      headers: { A: '1' },
      body: { k: 'v' },
      ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
    });
  });

  it('REQ-465: a signed POST with no body signs the empty string and sends no body', async () => {
    const { createHmac } = await import('node:crypto');
    const client = new FakeSideEffectClient().answer({ status: 200, body: {}, replayed: false });
    const step = plannedNode({
      type: 'http_request',
      params: { method: 'POST', url: `${world}/x` },
    });
    await httpRequestExecutor({ client }).execute(step, { ...ctx, signing });
    const [sent] = client.requests;
    expect(sent?.rawBody).toBeUndefined();
    expect(sent?.body).toBeUndefined();
    expect(sent?.headers['X-Signature']).toBe(
      createHmac('sha256', 'sign-key').update('').digest('hex'),
    );
  });
});

describe('a connection that was never made (REQ-585)', () => {
  const notSent = () =>
    new UpstreamError('upstream_network', 'transient', 'connect ECONNREFUSED', { notSent: true });

  it('REQ-585: fails transient with no attempt record and marks the result not sent, on every side-effect node', async () => {
    const cases = [
      [notifyExecutor, notify],
      [httpRequestExecutor, post],
      [orderActionExecutor, refund],
    ] as const;
    for (const [make, step] of cases) {
      const client = new FakeSideEffectClient().answer(notSent());
      const result = await make({ client, mockWorldUrl: world }).execute(step(), ctx);
      expect(result).toEqual({
        kind: 'failed',
        class: 'transient',
        error: { code: 'upstream_network', message: 'connect ECONNREFUSED' },
        notSent: true,
      });
    }
  });

  it('REQ-585: a connection lost after connecting keeps its record and no not-sent mark', () => {
    const lost = sendFailure(new UpstreamError('upstream_network', 'transient', 'socket hang up'));
    expect(lost.notSent).toBeUndefined();
    expect(lost.attempts).toEqual([
      { kind: 'http_call', status: null, replayed: false, errorCode: 'upstream_network' },
    ]);
  });

  it('REQ-585: a vendor with no idempotency key still retries a connection that was never made', () => {
    expect(sendFailureOnce(notSent())).toMatchObject({ class: 'transient', notSent: true });
    expect(
      sendFailureOnce(new UpstreamError('upstream_network', 'transient', 'socket hang up')),
    ).toMatchObject({ class: 'permanent' });
  });
});

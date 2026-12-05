import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const post = (h: ApiHarness, url: string, payload: unknown) =>
  h.app.inject({ method: 'POST', url, headers: JSON_HEADERS, payload: JSON.stringify(payload) });

const definition = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'a',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
  ],
  ...extra,
});

describe('AI input redaction through the api (REQ-571)', () => {
  it('REQ-571: production gives a new workflow the built-in patterns; graded stores it as sent', async () => {
    const made = await post(prod, '/workflows', definition('wf_redact_default'));
    expect(made.statusCode).toBe(201);
    expect(Workflow.parse(made.json()).definition.redaction).toEqual({
      patterns: ['email', 'phone', 'card'],
    });
    // An explicit block, even one that turns everything off, is kept.
    const off = await post(prod, '/workflows', definition('wf_redact_off', { redaction: {} }));
    expect(Workflow.parse(off.json()).definition.redaction).toEqual({});
    const plain = await post(graded, '/workflows', definition('wf_redact_graded'));
    expect(Workflow.parse(plain.json()).definition).not.toHaveProperty('redaction');
  });

  it('REQ-571: graded refuses a redaction block as v1 refused an unknown key, on create and edit', async () => {
    const block = { redaction: { patterns: ['email'] } };
    const made = await post(graded, '/workflows', definition('wf_redact_graded_block', block));
    expect(made.statusCode).toBe(400);
    expect(ErrorBody.parse(made.json()).error).toMatchObject({
      code: 'invalid_request',
      details: [{ path: 'body.redaction' }],
    });
    expect((await post(graded, '/workflows', definition('wf_redact_graded_edit'))).statusCode).toBe(
      201,
    );
    const edit = await graded.app.inject({
      method: 'PUT',
      url: '/workflows/wf_redact_graded_edit',
      headers: JSON_HEADERS,
      payload: JSON.stringify(definition('wf_redact_graded_edit', block)),
    });
    expect(edit.statusCode).toBe(400);
    // Nothing graded can send reaches invalid_redaction, so its document leaves the code and field out.
    const doc = JSON.stringify(
      (await graded.app.inject({ method: 'GET', url: '/docs/json' })).json(),
    );
    expect(doc).not.toContain('invalid_redaction');
    expect(doc).not.toContain('Masking for AI step prompts');
    const prodDoc = await prod.app.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
    expect(JSON.stringify(prodDoc.json())).toContain('invalid_redaction');
  });

  it('REQ-571: an edit without the block keeps the stored masking; an explicit {} clears it', async () => {
    const def = definition('wf_redact_edit');
    expect((await post(prod, '/workflows', def)).statusCode).toBe(201);
    const put = (body: unknown) =>
      prod.app.inject({
        method: 'PUT',
        url: '/workflows/wf_redact_edit',
        headers: JSON_HEADERS,
        payload: JSON.stringify(body),
      });
    const kept = await put({ ...def, name: 'renamed' });
    expect(kept.statusCode).toBe(200);
    expect(Workflow.parse(kept.json()).definition.redaction).toEqual({
      patterns: ['email', 'phone', 'card'],
    });
    const cleared = await put({ ...def, redaction: {} });
    expect(Workflow.parse(cleared.json()).definition.redaction).toEqual({});
  });

  it('REQ-571: a redaction block with a key it does not know is a 400 at create', async () => {
    const res = await post(
      prod,
      '/workflows',
      definition('wf_redact_key', { redaction: { fields: ['trigger.body.a'] } }),
    );
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_request');
  });

  it('REQ-571: publish refuses a redaction path outside the template roots with 422', async () => {
    const def = definition('wf_redact_bad', { redaction: { paths: ['trigger.secret'] } });
    expect((await post(prod, '/workflows', def)).statusCode).toBe(201);
    const res = await post(prod, '/workflows/wf_redact_bad/publish', {});
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_redaction');
  });
});

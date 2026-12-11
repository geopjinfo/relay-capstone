import { describe, expect, expectTypeOf, it } from 'vitest';
import { createRelayClient, type RequestBody, type ResponseBody } from '@relay/sdk';

describe('client types', () => {
  it('REQ-228: request and response helpers resolve to the generated shapes', () => {
    expectTypeOf<RequestBody<'/workflows/{workflowId}/trigger', 'post'>>().toHaveProperty('input');
    expectTypeOf<ResponseBody<'/runs/{runId}', 'get', 200>>().toHaveProperty('status');
    expectTypeOf<ResponseBody<'/workflows/{workflowId}/versions', 'get', 200>>().toHaveProperty(
      'next_before',
    );
  });

  it('REQ-444: settings rollback and import name each setting key in their versions maps', () => {
    type Versions = RequestBody<'/settings/runtime/rollback', 'post'>['versions'];
    expectTypeOf<Versions>().toEqualTypeOf<{
      api_key?: number;
      hook_ip?: number;
      hook_workflow?: number;
      publish_requires_review?: number;
      require_totp_for_admins?: number;
      session_absolute_hours?: number;
      session_idle_minutes?: number;
    }>();
    expectTypeOf<
      NonNullable<RequestBody<'/settings/import', 'post'>['versions']>
    >().toEqualTypeOf<Versions>();
    // A misspelled key no longer compiles.
    // @ts-expect-error hook_ips is not a setting key
    const typo: Versions = { hook_ips: 1 };
    expect(typo).toEqual({ hook_ips: 1 });
  });

  it('REQ-228: the Bearer token goes on every request and the base URL loses its trailing slash', async () => {
    const seen: Request[] = [];
    const client = createRelayClient({
      baseUrl: 'http://relay.test///',
      token: 'tok_1',
      headers: { 'x-trace': 'a' },
      fetch: (request) => {
        seen.push(request);
        return Promise.resolve(Response.json([], { status: 200 }));
      },
    });
    const res = await client.GET('/workflows');
    expect(res.data).toEqual([]);
    expect(
      seen.map((r) => [r.url, r.headers.get('authorization'), r.headers.get('x-trace')]),
    ).toEqual([['http://relay.test/workflows', 'Bearer tok_1', 'a']]);
  });
});

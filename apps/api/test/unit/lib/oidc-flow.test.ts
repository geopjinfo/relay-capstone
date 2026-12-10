import { describe, expect, it } from 'vitest';
import {
  clearedFlowCookie,
  flowCookie,
  flowFrom,
  OIDC_FLOW_SECONDS,
  ssoFlowCookie,
  ssoFlowFrom,
} from '../../../src/lib/oidc-flow.js';

const flow = {
  state: 's'.repeat(43),
  nonceSeed: 'n'.repeat(43),
  codeVerifier: 'v'.repeat(43),
  maxAgeSeconds: 3_600,
};
const NOW = 1_800_000_000_000;
const header = (setCookie: string): string => setCookie.split(';')[0] ?? '';

describe('OIDC flow cookie', () => {
  it('REQ-211: a flow round-trips through its __Host- cookie while it is fresh', () => {
    const set = flowCookie(flow, NOW);
    expect(set).toBe(
      `__Host-relay_oidc=${'s'.repeat(43)}.${'n'.repeat(43)}.${'v'.repeat(43)}.3600.1800000000; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax`,
    );
    expect(flowFrom(`a=b; ${header(set)}`, NOW + 1_000)).toEqual(flow);
    expect(flowFrom(header(set), NOW + OIDC_FLOW_SECONDS * 1_000)).toEqual(flow);
    expect(clearedFlowCookie()).toBe(
      '__Host-relay_oidc=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
  });

  it('REQ-436: refuses cookies without a valid authorization freshness limit', () => {
    const value = header(flowCookie(flow, NOW));
    for (const invalid of ['', '.0', '.-3600', '.3600.5', '.03600', '.36000000']) {
      expect(flowFrom(value.replace('.3600', invalid), NOW)).toBeNull();
    }
    const longest = { ...flow, maxAgeSeconds: 2_592_000 };
    expect(flowFrom(header(flowCookie(longest, NOW)), NOW)).toEqual(longest);
  });

  it('REQ-211: a stale, future-dated, doubled, renamed or malformed flow is no flow', () => {
    const value = header(flowCookie(flow, NOW));
    expect(flowFrom(value, NOW + (OIDC_FLOW_SECONDS + 1) * 1_000)).toBeNull();
    expect(flowFrom(value, NOW - 120_000)).toBeNull();
    expect(flowFrom(`${value}; ${value}`, NOW)).toBeNull();
    expect(flowFrom(value.replace('__Host-relay_oidc', 'relay_oidc'), NOW)).toBeNull();
    expect(flowFrom(value.replace(/\.1800000000$/, ''), NOW)).toBeNull();
    expect(flowFrom(value.replace('sss', 's!s'), NOW)).toBeNull();
    expect(flowFrom(undefined, NOW)).toBeNull();
    expect(flowFrom(`__Host-relay_oidc=${'x'.repeat(9_000)}`, NOW)).toBeNull();
  });

  it('REQ-736: an org sign-in carries its org beside the flow, in its own cookie', () => {
    const set = ssoFlowCookie('org_acme-1', flow, NOW);
    expect(set).toMatch(/^__Host-relay_sso=org_acme-1\.s{43}\./);
    expect(ssoFlowFrom(header(set), NOW + 1_000)).toEqual({ orgId: 'org_acme-1', flow });
    // The OIDC cookie and this one never stand in for each other.
    expect(flowFrom(header(set), NOW)).toBeNull();
    expect(ssoFlowFrom(header(flowCookie(flow, NOW)), NOW)).toBeNull();
    expect(ssoFlowFrom(header(set), NOW + (OIDC_FLOW_SECONDS + 1) * 1_000)).toBeNull();
    expect(ssoFlowFrom(header(set).replace('org_acme-1', 'ws_acme'), NOW)).toBeNull();
    expect(ssoFlowFrom(header(set).replace('org_acme-1.', 'org_acme-1'), NOW)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  CONSENT_FLOW_SECONDS,
  consentFlowCookie,
  consentFlowFrom,
  newConsentFlow,
} from '../../../src/lib/oauth-consent-flow.js';

const NOW = 1_800_000_000_000;

/** The cookie as the browser sends it back: name=value only. */
function sent(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

describe('OAuth2 consent flow cookie (REQ-466 part two)', () => {
  it('REQ-466: the flow cookie is host-only, HttpOnly, Secure, SameSite=Lax and lives 10 minutes', () => {
    const cookie = consentFlowCookie(newConsentFlow('MAIL', 3), NOW);
    expect(cookie.startsWith('__Host-relay_oauth_consent=')).toBe(true);
    expect(cookie.split('; ').slice(1)).toEqual([
      'Path=/',
      'Max-Age=600',
      'Secure',
      'HttpOnly',
      'SameSite=Lax',
    ]);
    expect(CONSENT_FLOW_SECONDS).toBe(600);
  });

  it('REQ-466: a cookie reads back to its flow until it is over 10 minutes old', () => {
    const flow = newConsentFlow('MAIL', 3);
    const header = sent(consentFlowCookie(flow, NOW));
    expect(consentFlowFrom(header, NOW)).toEqual(flow);
    expect(consentFlowFrom(header, NOW + 600_000)).toEqual(flow);
    expect(consentFlowFrom(header, NOW + 601_000)).toBeNull();
    // Issued too far in the future reads as forged, past a minute of skew.
    expect(consentFlowFrom(header, NOW - 61_000)).toBeNull();
  });

  it('REQ-466: a missing, doubled or altered cookie reads as no flow', () => {
    const header = sent(consentFlowCookie(newConsentFlow('MAIL', 3), NOW));
    expect(consentFlowFrom(undefined, NOW)).toBeNull();
    expect(consentFlowFrom(`${header}; ${header}`, NOW)).toBeNull();
    expect(consentFlowFrom(header.replace('.MAIL.', '.MA-IL.'), NOW)).toBeNull();
    expect(consentFlowFrom(header.replace('.MAIL.3.', '.MAIL.0.'), NOW)).toBeNull();
    expect(consentFlowFrom(`${header}.extra`, NOW)).toBeNull();
  });
});

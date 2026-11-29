import { describe, expect, it } from 'vitest';
import {
  clearedSessionCookie,
  hashSessionToken,
  mintSessionToken,
  sessionCookie,
  sessionTokenFrom,
} from '../../../src/lib/session-token.js';

describe('session tokens and cookies', () => {
  it('REQ-211: a minted token is 43 base64url characters and its stored hash is its SHA-256', () => {
    const a = mintSessionToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.tokenSha256.equals(hashSessionToken(a.token))).toBe(true);
    expect(mintSessionToken().token).not.toBe(a.token);
  });

  it('REQ-211: the token is read only from the exact __Host- cookie, once, in the minted shape', () => {
    const { token } = mintSessionToken();
    expect(sessionTokenFrom(`theme=dark; __Host-relay_session=${token}`)).toBe(token);
    expect(sessionTokenFrom(`__Host-relay_session=${token};x=1`)).toBe(token);
    expect(sessionTokenFrom(undefined)).toBeNull();
    expect(sessionTokenFrom(`relay_session=${token}`)).toBeNull();
    expect(sessionTokenFrom(`__host-relay_session=${token}`)).toBeNull();
    expect(sessionTokenFrom(`__Host-relay_session=short`)).toBeNull();
    // A second copy is refused rather than guessed between.
    expect(
      sessionTokenFrom(`__Host-relay_session=${token}; __Host-relay_session=${token}`),
    ).toBeNull();
    expect(sessionTokenFrom(`a=${'x'.repeat(9_000)}; __Host-relay_session=${token}`)).toBeNull();
  });

  it('REQ-211: the cookie is Secure, HttpOnly, SameSite=Lax, Path=/ with no Domain', () => {
    const set = sessionCookie('tok', 43_200.7);
    expect(set).toBe(
      '__Host-relay_session=tok; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=Lax',
    );
    expect(set).not.toMatch(/domain=/i);
    expect(clearedSessionCookie()).toBe(
      '__Host-relay_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
  });
});

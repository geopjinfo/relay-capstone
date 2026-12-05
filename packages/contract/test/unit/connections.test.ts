import { describe, expect, it } from 'vitest';
import { normalizeOrigin, PutConnectionRequest } from '../../src/connections.js';

describe('connections contract (REQ-460)', () => {
  it.each([
    ['https://API.Example.com', 'https://api.example.com:443'],
    ['https://api.example.com/', 'https://api.example.com:443'],
    ['http://api.example.com', 'http://api.example.com:80'],
    ['https://api.example.com:8443', 'https://api.example.com:8443'],
    ['http://intranet.example:443', 'http://intranet.example:443'],
    ['https://[2001:db8::1]', 'https://[2001:db8::1]:443'],
    ['https://xn--bcher-kva.example', 'https://xn--bcher-kva.example:443'],
  ])('REQ-460: %s normalises to %s', (raw, origin) => {
    expect(normalizeOrigin(raw)).toBe(origin);
  });

  it.each([
    'ftp://api.example.com',
    'file:///etc/passwd',
    'https://user@api.example.com',
    'https://api.example.com/v1',
    'https://api.example.com//',
    'https://api.example.com?',
    'https://api.example.com/?q=1',
    'https://api.example.com#',
    'api.example.com',
    'https://*.example.com',
    'https://api.example.com.',
    'https://api.example.com:0',
    '',
  ])('REQ-460: %s is not an origin', (raw) => {
    expect(normalizeOrigin(raw)).toBeNull();
  });

  it('REQ-460: each type takes only its own config and secret fields', () => {
    const origins = ['https://a.example'];
    expect(
      PutConnectionRequest.safeParse({
        type: 'basic',
        config: { username: 'svc' },
        secrets: { password: 'p' },
        allowed_origins: origins,
      }).success,
    ).toBe(true);
    for (const bad of [
      { type: 'basic', config: { username: 'a:b' }, allowed_origins: origins },
      { type: 'basic', config: {}, allowed_origins: origins },
      { type: 'bearer', config: { header: 'x' }, allowed_origins: origins },
      {
        type: 'hmac',
        config: { header: 'X-Sig', algorithm: 'md5', encoding: 'hex' },
        allowed_origins: origins,
      },
      { type: 'api_key', config: { header: 'Transfer-Encoding' }, allowed_origins: origins },
    ]) {
      expect(PutConnectionRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

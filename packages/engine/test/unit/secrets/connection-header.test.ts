import { describe, expect, it } from 'vitest';
import {
  parseCredentials,
  renderHeader,
  requestOrigin,
} from '../../../src/secrets/connection-header.js';

describe('connection header rendering (REQ-460)', () => {
  it('REQ-460: a request origin is scheme://host:port with the default port filled in', () => {
    expect(requestOrigin('https://api.example.test/a?b=1')).toBe('https://api.example.test:443');
    expect(requestOrigin('http://API.example.test/a')).toBe('http://api.example.test:80');
    expect(requestOrigin('https://api.example.test:8443/a')).toBe('https://api.example.test:8443');
    expect(requestOrigin('ftp://api.example.test/a')).toBeNull();
    expect(requestOrigin('not a url')).toBeNull();
  });

  it('REQ-460: basic encodes a non-ASCII user and password as UTF-8 (RFC 7617)', () => {
    expect(
      renderHeader('c', 'Authorization', {
        type: 'basic',
        config: { username: 'jos\u00e9' },
        secrets: { password: '\u20ac' },
      }),
    ).toEqual({
      ok: true,
      value: `Basic ${Buffer.from('jos\u00e9:\u20ac', 'utf8').toString('base64')}`,
    });
  });

  it('REQ-460: bearer and basic fill only Authorization, whatever its case', () => {
    expect(
      renderHeader('c', 'authorization', { type: 'bearer', config: {}, secrets: { token: 't' } }),
    ).toEqual({ ok: true, value: 'Bearer t' });
    expect(
      renderHeader('c', 'Authorization', {
        type: 'basic',
        config: { username: 'u' },
        secrets: { password: 'p:w' },
      }),
    ).toEqual({ ok: true, value: `Basic ${Buffer.from('u:p:w').toString('base64')}` });
    expect(
      renderHeader('c', 'X-Token', { type: 'bearer', config: {}, secrets: { token: 't' } }).ok,
    ).toBe(false);
  });

  it('REQ-460: an api key fills only the header its connection names', () => {
    const key = { type: 'api_key', config: { header: 'X-Api-Key' }, secrets: { key: 'k' } };
    expect(renderHeader('c', 'x-api-key', key)).toEqual({ ok: true, value: 'k' });
    expect(renderHeader('c', 'Authorization', key).ok).toBe(false);
  });

  it('REQ-460: an hmac connection or a missing field never renders', () => {
    expect(
      renderHeader('c', 'X-Signature', {
        type: 'hmac',
        config: { header: 'X-Signature' },
        secrets: { secret: 's' },
      }).ok,
    ).toBe(false);
    expect(renderHeader('c', 'Authorization', { type: 'bearer', config: {}, secrets: {} }).ok).toBe(
      false,
    );
  });

  it('REQ-460: a refusal names the connection and header but never the credential', () => {
    const r = renderHeader('crm', 'X-Other', {
      type: 'bearer',
      config: {},
      secrets: { token: 'very-secret' },
    });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('very-secret');
  });

  it('REQ-460: opened credentials parse only as a JSON object of strings', () => {
    expect(parseCredentials('{"token":"t","other":"o"}')).toEqual({ token: 't', other: 'o' });
    for (const bad of ['not json', '[]', 'null', '"t"', '{"token":1}', '{"a":{"b":"c"}}'])
      expect(parseCredentials(bad), bad).toBeNull();
  });
});

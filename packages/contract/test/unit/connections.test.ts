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

  it('REQ-465: no connection names Content-Type, which the client sets for a JSON body', () => {
    const origins = ['https://api.example.test'];
    for (const bad of [
      {
        type: 'hmac',
        config: { header: 'content-type', algorithm: 'sha256', encoding: 'hex' },
        secrets: { secret: 's' },
        allowed_origins: origins,
      },
      {
        type: 'api_key',
        config: { header: 'Content-Type' },
        secrets: { key: 'k' },
        allowed_origins: origins,
      },
    ]) {
      expect(PutConnectionRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('REQ-460: a header credential is printable Latin-1 with no outer space, so what is sent is what was stored', () => {
    const put = (token: string) =>
      PutConnectionRequest.safeParse({
        type: 'bearer',
        config: {},
        secrets: { token },
        allowed_origins: ['https://a.example'],
      }).success;
    expect(put('tok_live-abc.123/=')).toBe(true);
    expect(put('caf\u00e9')).toBe(true);
    for (const bad of [
      'tok\n',
      'tok\r\nX-Evil: 1',
      ' tok',
      'tok ',
      '\ttok',
      'tok\u0100',
      'tok\u{1F511}',
      'a\u007fb',
    ])
      expect(put(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('oauth2 client-credentials connections (REQ-466)', () => {
  const base = {
    type: 'oauth2_client_credentials',
    config: { token_url: 'https://auth.example.com/oauth/token', client_id: 'relay' },
    secrets: { client_secret: 'shh' },
    allowed_origins: ['https://api.example.com'],
  };
  const parse = (config: Record<string, unknown>) =>
    PutConnectionRequest.safeParse({ ...base, config: { ...base.config, ...config } });

  it('REQ-466: takes a token URL, client id, scope and audience, with Basic client auth by default', () => {
    const ok = parse({ scope: 'a.read b:write', audience: 'https://api.example.com' });
    expect(ok.success && ok.data.config).toEqual({
      token_url: 'https://auth.example.com/oauth/token',
      client_id: 'relay',
      scope: 'a.read b:write',
      audience: 'https://api.example.com',
      client_auth: 'basic',
    });
    expect(parse({ client_auth: 'body' }).success).toBe(true);
    // RFC 6749 VSCHAR: a space inside a client id is allowed.
    expect(parse({ client_id: 'relay client' }).success).toBe(true);
    expect(parse({ client_id: 'x'.repeat(256) }).success).toBe(true);
    expect(parse({ token_url: 'http://localhost:9300/token' }).success).toBe(true);
  });

  it('REQ-466: refuses a token URL off https, with user info, query or fragment, and bad ids or scopes', () => {
    for (const config of [
      { token_url: 'http://auth.example.com/token' },
      { token_url: 'https://u:p@auth.example.com/token' },
      { token_url: 'https://auth.example.com/token?x=1' },
      { token_url: 'https://auth.example.com/token#f' },
      { token_url: 'ftp://auth.example.com/token' },
      { client_id: ' outer' },
      { client_id: 'outer ' },
      { client_id: 'tab\there' },
      { client_id: '' },
      { client_id: 'x'.repeat(257) },
      { scope: 'a'.repeat(1001) },
      { audience: 'a'.repeat(501) },
      { scope: 'two  spaces' },
      { scope: 'quote"d' },
      { client_auth: 'jwt' },
      { extra: 'x' },
    ]) {
      expect(parse(config).success, JSON.stringify(config)).toBe(false);
    }
    expect(
      PutConnectionRequest.safeParse({ ...base, secrets: { client_secret: 'x', token: 'y' } })
        .success,
    ).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  MCP_TOOLS_MAX,
  mcpToolNames,
  normalizeOrigin,
  PutConnectionRequest,
} from '../../src/connections.js';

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

describe('oauth2 authorization-code connections (REQ-466 part two)', () => {
  const base = {
    type: 'oauth2_authorization_code',
    config: {
      authorize_url: 'https://auth.example.com/oauth/authorize',
      token_url: 'https://auth.example.com/oauth/token',
      client_id: 'relay',
    },
    secrets: { client_secret: 'shh' },
    allowed_origins: ['https://api.example.com'],
  };
  const parse = (config: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    PutConnectionRequest.safeParse({ ...base, ...rest, config: { ...base.config, ...config } });

  it('REQ-466: takes an authorize URL beside the client-credentials settings', () => {
    const ok = parse({ scope: 'mail.send offline_access', audience: 'https://api.example.com' });
    expect(ok.success && ok.data.config).toMatchObject({
      authorize_url: 'https://auth.example.com/oauth/authorize',
      token_url: 'https://auth.example.com/oauth/token',
      client_id: 'relay',
      scope: 'mail.send offline_access',
    });
    expect(parse({ authorize_url: 'http://127.0.0.1:9300/authorize' }).success).toBe(true);
  });

  it('REQ-466: refuses a missing or unsafe authorize URL, and a secret other than client_secret', () => {
    const noAuthorize = { token_url: base.config.token_url, client_id: base.config.client_id };
    expect(PutConnectionRequest.safeParse({ ...base, config: noAuthorize }).success).toBe(false);
    for (const authorize_url of [
      'http://auth.example.com/authorize',
      'https://u:p@auth.example.com/authorize',
      'https://auth.example.com/authorize?prompt=consent',
      'https://auth.example.com/authorize#f',
      'javascript:alert(1)',
    ]) {
      expect(parse({ authorize_url }).success, authorize_url).toBe(false);
    }
    expect(parse({}, { secrets: { token: 'shh' } }).success).toBe(false);
  });
});

describe('mcp connections (REQ-470)', () => {
  const base = {
    type: 'mcp',
    config: {
      url: 'https://mcp.example.com/mcp',
      tools: 'search_issues, get_issue,create_issue',
      read_only_tools: 'search_issues,get_issue',
    },
    secrets: { token: 'Bearer mcp_live_x' },
    allowed_origins: ['https://mcp.example.com'],
  };
  const parse = (config: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    PutConnectionRequest.safeParse({ ...base, ...rest, config: { ...base.config, ...config } });

  it('REQ-470: takes a Streamable HTTP url, a tool allowlist and a read-only subset, with an optional token', () => {
    const ok = parse({});
    expect(ok.success && ok.data.config).toEqual(base.config);
    expect(mcpToolNames(base.config.tools)).toEqual(['search_issues', 'get_issue', 'create_issue']);
    expect(mcpToolNames(undefined)).toEqual([]);
    expect(parse({ url: 'http://127.0.0.1:9400/mcp' }).success).toBe(true);
    expect(parse({ read_only_tools: undefined }).success).toBe(true);
    expect(parse({}, { secrets: {} }).success).toBe(true);
    const many = Array.from({ length: MCP_TOOLS_MAX }, (_, i) => `tool.${String(i)}`).join(',');
    expect(parse({ tools: many, read_only_tools: undefined }).success).toBe(true);
  });

  it('REQ-470: refuses an unsafe url, a bad or repeated tool name, too many tools, and a read-only tool off the allowlist', () => {
    for (const url of [
      'http://mcp.example.com/mcp',
      'https://u:p@mcp.example.com/mcp',
      'https://mcp.example.com/mcp#x',
      'https://mcp.example.com/mcp?api_key=sk_live_x',
      'ws://mcp.example.com/mcp',
      'not a url',
    ])
      expect(parse({ url }).success, url).toBe(false);
    for (const tools of ['', ' , ', 'a b', 'a;b', 'x'.repeat(129), 'a,a'])
      expect(parse({ tools, read_only_tools: undefined }).success, tools).toBe(false);
    const tooMany = Array.from({ length: MCP_TOOLS_MAX + 1 }, (_, i) => `t${String(i)}`).join(',');
    expect(parse({ tools: tooMany, read_only_tools: undefined }).success).toBe(false);
    const offList = parse({ read_only_tools: 'search_issues,delete_repo' });
    expect(offList.success).toBe(false);
    expect(offList.error?.issues[0]?.path).toEqual(['config', 'read_only_tools']);
    expect(parse({}, { secrets: { token: 'x', key: 'y' } }).success).toBe(false);
    expect(parse({ extra: 'x' }).success).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  parseCredentials,
  renderHeader,
  requestOrigin,
  signBody,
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

  it("REQ-470: an mcp connection's token never renders as a header, even in Authorization", () => {
    const r = renderHeader('gh_mcp', 'Authorization', {
      type: 'mcp',
      config: { url: 'https://mcp.example.com/mcp', tools: 'search' },
      secrets: { token: 'Bearer mcp-secret' },
    });
    expect(r).toEqual({
      ok: false,
      message: "connection gh_mcp is an mcp connection, which only an agent's MCP tools use",
    });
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

describe('hmac body signing (REQ-465)', () => {
  it('REQ-465: signs the UTF-8 body with the RFC 4231 vectors, in hex or base64', async () => {
    const data = 'what do ya want for nothing?';
    expect(await signBody(data, 'Jefe', 'sha256', 'hex')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
    expect(await signBody(data, 'Jefe', 'sha512', 'hex')).toBe(
      '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737',
    );
    expect(await signBody(data, 'Jefe', 'sha256', 'base64')).toBe(
      Buffer.from(
        '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
        'hex',
      ).toString('base64'),
    );
  });

  it('REQ-465: a non-ASCII body and key are signed as their UTF-8 bytes', async () => {
    const { createHmac } = await import('node:crypto');
    expect(await signBody('{"name":"Zoë"}', 'clé', 'sha256', 'hex')).toBe(
      createHmac('sha256', Buffer.from('clé', 'utf8'))
        .update('{"name":"Zoë"}', 'utf8')
        .digest('hex'),
    );
  });
});

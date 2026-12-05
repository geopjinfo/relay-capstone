import { describe, expect, it } from 'vitest';
import { ConfigError, loadTrustdeskConfig } from '../../src/config.js';

const URL_OK = 'postgres://relay:relay@localhost:5432/relay';

describe('trustdesk config', () => {
  it('REQ-540: needs only a database URL and defaults the rest', () => {
    const c = loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK });
    expect(c.http).toEqual({ host: '127.0.0.1', port: 8095, drainMs: 5000 });
    expect(c.dataDir).toBeUndefined();
    expect(c.relay).toEqual({ baseUrl: 'http://127.0.0.1:8080', timeoutMs: 3000 });
    expect(c.authCacheMs).toBe(30_000);
  });

  it('REQ-541: bounds the Relay timeout and the auth cache', () => {
    let err: unknown;
    try {
      loadTrustdeskConfig({
        TRUSTDESK_DATABASE_URL: URL_OK,
        TRUSTDESK_RELAY_URL: 'not a url',
        TRUSTDESK_RELAY_TIMEOUT_MS: '10',
        TRUSTDESK_AUTH_CACHE_MS: '-1',
      });
    } catch (e) {
      err = e;
    }
    if (!(err instanceof ConfigError)) throw new Error('expected a ConfigError');
    expect([...err.variables].sort()).toEqual([
      'TRUSTDESK_AUTH_CACHE_MS',
      'TRUSTDESK_RELAY_TIMEOUT_MS',
      'TRUSTDESK_RELAY_URL',
    ]);
  });

  it('REQ-540: an empty TRUSTDESK_DATA_DIR means the bundled dataset', () => {
    expect(
      loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_DATA_DIR: '' }).dataDir,
    ).toBeUndefined();
    expect(
      loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_DATA_DIR: '/pack/data' })
        .dataDir,
    ).toBe('/pack/data');
  });

  it('REQ-540: names every bad variable and never reads Relay variables', () => {
    let err: unknown;
    try {
      loadTrustdeskConfig({
        DATABASE_URL: URL_OK,
        TRUSTDESK_PORT: '70000',
      });
    } catch (e) {
      err = e;
    }
    if (!(err instanceof ConfigError)) throw new Error('expected a ConfigError');
    expect([...err.variables].sort()).toEqual(['TRUSTDESK_DATABASE_URL', 'TRUSTDESK_PORT']);
  });

  it('REQ-541: the Relay URL is http or https, with no credentials in it', () => {
    for (const url of ['ftp://api:8080', 'http://u:p@api:8080', 'file:///etc/passwd'])
      expect(() =>
        loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_RELAY_URL: url }),
      ).toThrow(ConfigError);
    expect(
      loadTrustdeskConfig({
        TRUSTDESK_DATABASE_URL: URL_OK,
        TRUSTDESK_RELAY_URL: 'https://r.example',
      }).relay.baseUrl,
    ).toBe('https://r.example');
  });

  it('REQ-545: the tool token is off unless set, and must be at least 32 characters', () => {
    expect(loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK }).toolToken).toBeNull();
    expect(
      loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_TOOL_TOKEN: '' }).toolToken,
    ).toBeNull();
    const token = 't'.repeat(32);
    expect(
      loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_TOOL_TOKEN: token })
        .toolToken,
    ).toBe(token);
    for (const bad of ['short', `${'t'.repeat(32)} x`]) {
      expect(() =>
        loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK, TRUSTDESK_TOOL_TOKEN: bad }),
      ).toThrow(ConfigError);
    }
  });
});

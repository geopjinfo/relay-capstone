import { describe, expect, it } from 'vitest';
import { ConfigError, loadTrustdeskConfig } from '../../src/config.js';

const URL_OK = 'postgres://relay:relay@localhost:5432/relay';

describe('trustdesk config', () => {
  it('REQ-540: needs only a database URL and defaults the rest', () => {
    const c = loadTrustdeskConfig({ TRUSTDESK_DATABASE_URL: URL_OK });
    expect(c.http).toEqual({ host: '127.0.0.1', port: 8095, drainMs: 5000 });
    expect(c.dataDir).toBeUndefined();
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
});

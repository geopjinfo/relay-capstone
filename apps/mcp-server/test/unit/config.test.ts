import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';

const KEY = `rly_test_${'a'.repeat(36)}`;

describe('MCP server config (REQ-134, REQ-471)', () => {
  it('REQ-134: fills the defaults and keeps an origin only', () => {
    expect(loadConfig({ RELAY_API_KEY: KEY })).toEqual({
      apiUrl: 'http://localhost:8080',
      apiKey: KEY,
      consoleUrl: undefined,
      workflowAllowlist: [],
      httpTimeoutMs: 5000,
    });
    const c = loadConfig({
      RELAY_API_KEY: KEY,
      RELAY_API_URL: 'https://relay.example.com/',
      RELAY_CONSOLE_URL: 'https://relay.example.com/console/',
      MCP_WORKFLOW_ALLOWLIST: ' wf_a, wf_b ,',
      MCP_HTTP_TIMEOUT_MS: '2500',
    });
    expect(c).toMatchObject({
      apiUrl: 'https://relay.example.com',
      consoleUrl: 'https://relay.example.com/console/',
      workflowAllowlist: ['wf_a', 'wf_b'],
      httpTimeoutMs: 2500,
    });
  });

  it('REQ-471: takes only a Relay API key, never the demo token, and never echoes the value', () => {
    for (const bad of [
      undefined,
      '',
      'demo-token-'.padEnd(43, 'x'),
      'rly_prod_' + 'a'.repeat(36),
      `${KEY}x`,
    ]) {
      const err = (() => {
        try {
          loadConfig({ RELAY_API_KEY: bad });
        } catch (e) {
          return e;
        }
        return undefined;
      })();
      expect(err).toBeInstanceOf(ConfigError);
      expect(String(err)).toContain('RELAY_API_KEY');
      if (bad !== undefined && bad !== '') expect(String(err)).not.toContain(bad);
    }
    expect(loadConfig({ RELAY_API_KEY: `rly_live_${'Z9'.repeat(18)}` }).apiKey).toMatch(
      /^rly_live_/,
    );
  });

  it('REQ-471: sends the key over http only to loopback', () => {
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080'])
      expect(loadConfig({ RELAY_API_KEY: KEY, RELAY_API_URL: url }).apiUrl).toBe(url);
  });

  it('REQ-134: a bad value stops it with the variable name', () => {
    const cases: [string, string][] = [
      ['RELAY_API_URL', 'ftp://relay.example.com'],
      ['RELAY_API_URL', 'http://relay.example.com'],
      ['RELAY_API_URL', 'https://relay.example.com/api'],
      ['RELAY_API_URL', 'https://relay.example.com/?x=1'],
      ['RELAY_CONSOLE_URL', 'https://relay.example.com/#/runs'],
      ['MCP_WORKFLOW_ALLOWLIST', 'wf_a,../approvals'],
      ['MCP_HTTP_TIMEOUT_MS', '50'],
      ['MCP_HTTP_TIMEOUT_MS', 'soon'],
    ];
    for (const [name, value] of cases)
      expect(() => loadConfig({ RELAY_API_KEY: KEY, [name]: value }), `${name}=${value}`).toThrow(
        new RegExp(name),
      );
  });
});

import { CREDENTIAL_HEADER } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { REDACTED, redactInput } from '../../../src/services/redact-input.js';

describe('redactInput', () => {
  it("REQ-494: a call_operation's credential header params and every auth value but a connection reference are stored redacted", () => {
    const out = redactInput({
      integration: 'Pay',
      header: { 'X-Api-Key': 'sk_live', 'x-request-tag': 'relay' },
      auth: {
        Authorization: 'Bearer sk_live',
        'x-vendor-token': 'tok',
        'x-pay-key': { $connection: 'pay_key' },
        'x-odd': { $connection: 'pay_key', extra: 'sk_live' },
      },
      body: { amount: 5 },
    });
    expect(out).toEqual({
      integration: 'Pay',
      header: { 'X-Api-Key': REDACTED, 'x-request-tag': 'relay' },
      auth: {
        Authorization: REDACTED,
        'x-vendor-token': REDACTED,
        'x-pay-key': { $connection: 'pay_key' },
        'x-odd': REDACTED,
      },
      body: { amount: 5 },
    });
  });

  it.each([
    'Authorization',
    'proxy-authorization',
    'COOKIE',
    'X-Relay-Secret',
    'x-api-key',
    'Api-Key',
  ])('REQ-021: replaces the value of the %s header', (name) => {
    const out = redactInput({ url: 'http://x', headers: { [name]: 'secret-value', Accept: 'a' } });
    expect(out).toEqual({ url: 'http://x', headers: { [name]: REDACTED, Accept: 'a' } });
  });

  // Every name the api redacts on read, from the contract's own pattern, so a change there lands here.
  const contractNames = /^\^\((.+)\)\$$/.exec(CREDENTIAL_HEADER.source)?.[1]?.split('|') ?? [];

  it('REQ-021: stores redacted exactly the headers the api redacts on read', () => {
    expect(contractNames.length).toBeGreaterThan(0);
    const names = [
      ...contractNames,
      ...contractNames.map((n) => n.toUpperCase()),
      'accept',
      'x-trace',
      // Credential-looking names outside the list: the api shows these on read, so storing them
      // redacted would mean the worker and the api no longer agree.
      'x-auth-token',
      'x-secret',
    ];
    const headers = Object.fromEntries(names.map((n) => [n, 'v']));
    const expected = Object.fromEntries(
      names.map((n) => [n, CREDENTIAL_HEADER.test(n) ? REDACTED : 'v']),
    );
    expect(redactInput({ headers })).toEqual({ headers: expected });
    expect(Object.values(expected).filter((v) => v === REDACTED)).toHaveLength(
      contractNames.length * 2,
    );
  });

  it('REQ-021: leaves lookalike header names alone', () => {
    const headers = { 'x-authorization-hint': 'v', 'my-cookie-jar': 'v' };
    expect(redactInput({ headers })).toEqual({ headers });
  });

  it.each([
    ['no headers', {}],
    ['an array', { headers: ['a'] }],
    ['a string', { headers: 'h' }],
  ])('REQ-021: copies an input with %s unchanged', (_name, input) => {
    expect(redactInput(input)).toEqual(input);
  });

  it('REQ-021: never changes the input the executor sends', () => {
    const input = { headers: { authorization: 'Bearer t' } };
    redactInput(input);
    expect(input.headers.authorization).toBe('Bearer t');
  });

  it("REQ-286: masks credential headers inside an agent turn's tools, leaving the rest", () => {
    const tools = {
      lookup: {
        description: 'd',
        request: {
          method: 'GET',
          url: 'http://h/x',
          headers: { authorization: 'Bearer t', accept: 'json' },
        },
      },
      plain: { description: 'p' },
    };
    expect(redactInput({ prompt: 'p', tools })).toEqual({
      prompt: 'p',
      tools: {
        lookup: {
          description: 'd',
          request: {
            method: 'GET',
            url: 'http://h/x',
            headers: { authorization: '[Redacted]', accept: 'json' },
          },
        },
        plain: { description: 'p' },
      },
    });
  });
});

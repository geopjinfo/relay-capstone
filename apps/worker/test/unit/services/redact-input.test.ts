import { describe, expect, it } from 'vitest';
import { REDACTED, redactInput } from '../../../src/services/redact-input.js';

describe('redactInput', () => {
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
});

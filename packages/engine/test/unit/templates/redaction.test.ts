import { describe, expect, it } from 'vitest';
import { redactionIssues, redactorFor, scrubText } from '../../../src/templates/redaction.js';

describe('AI input redaction (REQ-571)', () => {
  it('REQ-571: a listed path masks its value and everything under it', () => {
    const redact = redactorFor({ paths: ['trigger.body.customer'] });
    expect(redact('trigger.body.customer', { email: 'a@b.co' })).toBe('[masked]');
    expect(redact('trigger.body.customer.email', 'a@b.co')).toBe('[masked]');
    expect(redact('trigger.body.message', 'hello')).toBe('hello');
  });

  it('REQ-571: a parent reference keeps its shape with the listed field masked inside', () => {
    const redact = redactorFor({
      paths: ['trigger.body.customer.email', 'trigger.body.items.*.card'],
    });
    expect(
      redact('trigger.body', {
        customer: { email: 'a@b.co', name: 'Ann' },
        items: [{ card: '4111', sku: 'x' }, { sku: 'y' }],
      }),
    ).toEqual({
      customer: { email: '[masked]', name: 'Ann' },
      items: [{ card: '[masked]', sku: 'x' }, { sku: 'y' }],
    });
  });

  it('REQ-571: * matches any one key or index, and node outputs can be listed', () => {
    const redact = redactorFor({ paths: ['nodes.lookup.output.*.phone'] });
    expect(redact('nodes.lookup.output.0.phone', '555')).toBe('[masked]');
    expect(redact('nodes.lookup.output.0.name', 'Ann')).toBe('Ann');
    expect(redact('nodes.other.output.0.phone', '555')).toBe('555');
  });

  it('REQ-571: the built-in patterns mask emails, phone numbers and Luhn-valid card numbers in text', () => {
    expect(scrubText('mail ann.lee+x@example.co.uk now', ['email'])).toBe('mail [email] now');
    expect(scrubText('call +1 (415) 555-0134 or 020 7946 0958', ['phone'])).toBe(
      'call [phone] or [phone]',
    );
    expect(scrubText('card 4111 1111 1111 1111 ok', ['card'])).toBe('card [card] ok');
    // Not Luhn-valid: an order number of the same length stays.
    expect(scrubText('order 4111 1111 1111 1112', ['card'])).toBe('order 4111 1111 1111 1112');
  });

  it('REQ-571: the phone pattern leaves dates, timestamps, ids, IPs and decimals alone', () => {
    for (const text of [
      '2026-12-05',
      'ts 2026-12-05 10:30',
      '(2026-12-05 10:30)',
      '10:30 2026-12-05',
      'v1.2 2026-12-05 10:30',
      '12-05-2026 10:30',
      'order 1234567890',
      'ids 12345 67890',
      'ip 192.168.100.200',
      'amount 1234.5678.90',
      'ord_12345',
      'v1.2.3',
      'qty 12 x 3',
    ]) {
      expect(scrubText(text, ['phone']), text).toBe(text);
    }
  });

  it('REQ-571: a phone at the end of a sentence or before a dash is still masked', () => {
    expect(scrubText('Call me at +1 415 555 0134.', ['phone'])).toBe('Call me at [phone].');
    expect(scrubText('Call 415-555-0134.', ['phone'])).toBe('Call [phone].');
    expect(scrubText('dial +14155550134 now', ['phone'])).toBe('dial [phone] now');
  });

  it('REQ-571: the patterns stay linear on a megabyte of hostile text', () => {
    for (const text of ['a'.repeat(1_000_000), '1 '.repeat(500_000), `${'a.'.repeat(400_000)}@`]) {
      const started = performance.now();
      scrubText(text, ['email', 'phone', 'card']);
      expect(performance.now() - started, text.slice(0, 8)).toBeLessThan(2_000);
    }
  });

  it('REQ-571: patterns reach strings and keys anywhere inside an object value', () => {
    const redact = redactorFor({ patterns: ['email'] });
    expect(redact('trigger.body', { contact: ['x@y.io', 3], 'a@b.co': 'k' })).toEqual({
      contact: ['[email]', 3],
      '[email]': 'k',
    });
  });

  it('REQ-571: paths are checked: path lookups under trigger.body or a known node output only', () => {
    const read = (rules: Parameters<typeof redactionIssues>[0]) =>
      redactionIssues(rules, ['n1']).map((i) => `${i.path}: ${i.message}`);
    expect(read({ paths: ['trigger.body.a', 'nodes.n1.output.*.x'] })).toEqual([]);
    expect(
      read({
        paths: ['trigger.secret', 'nodes.ghost.output.a', 'trigger.body.a b', '*.body', ''],
        patterns: ['ssn'],
      }),
    ).toEqual([
      'redaction.paths.0: must start with trigger.body or nodes.<id>.output',
      'redaction.paths.1: no node "ghost" in this workflow',
      'redaction.paths.2: must be a dotted path with no spaces or brackets',
      'redaction.paths.3: must start with trigger.body or nodes.<id>.output',
      'redaction.paths.4: must be a dotted path with no spaces or brackets',
      'redaction.patterns.0: must be one of email, phone, card',
    ]);
  });
});

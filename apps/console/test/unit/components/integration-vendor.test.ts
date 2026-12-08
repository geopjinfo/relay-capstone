import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { monogram, stepVendor, vendorOf } from '../../../src/components/integration-vendor.js';

const css = (name: string): string =>
  readFileSync(new URL(`../../../src/styles/${name}`, import.meta.url), 'utf8');

/** The body of one `@utility` block, up to the closing brace at the start of a line. */
function utility(source: string, name: string): string {
  const start = source.indexOf(`@utility ${name} {`);
  if (start < 0) throw new Error(`no @utility ${name}`);
  const end = source.indexOf('\n}', start);
  return source.slice(start, end);
}

describe('integration marks (REQ-511)', () => {
  it('REQ-511: a monogram is the first letters of two words, else two letters of one', () => {
    expect(monogram('Slack')).toBe('Sl');
    expect(monogram('Google Sheets')).toBe('GS');
    expect(monogram('shopApi')).toBe('SA');
    expect(monogram('acme-billing_v2')).toBe('AB');
    expect(monogram('x')).toBe('X');
    expect(monogram('ölwerk')).toBe('Öl');
    expect(monogram('--')).toBe('?');
  });

  it('REQ-511: first-party step types name their vendor; call_operation names its integration', () => {
    expect(vendorOf('slack_message')).toBe('Slack');
    expect(vendorOf('sheets_append_row')).toBe('Google Sheets');
    expect(vendorOf('airtable_find_records')).toBe('Airtable');
    expect(vendorOf('notion_update_page')).toBe('Notion');
    expect(vendorOf('send_email')).toBe('Email');
    for (const type of [
      'http_request',
      'ai',
      'approval',
      'call_operation',
      'retrieve',
      'send_email_x',
    ])
      expect(vendorOf(type)).toBeNull();
    expect(stepVendor('call_operation', { integration: 'shopApi' })).toBe('shopApi');
    for (const params of [
      undefined,
      null,
      {},
      { integration: '' },
      { integration: 7 },
      { integration: '{{trigger.body.api}}' },
    ])
      expect(stepVendor('call_operation', params)).toBeNull();
    expect(stepVendor('slack_message', undefined)).toBe('Slack');
  });

  it('REQ-511: the light and dark files switch by the same theme rules as the tokens', () => {
    const tokens = css('tokens.css');
    const global = css('global.css');
    // The dark tokens apply where the theme is forced dark, or the system is dark and the page
    // hasn't forced light; the mark files follow exactly those two selectors.
    const forced = ":root[data-theme='dark']";
    const system = ":root:not([data-theme='light'])";
    expect(tokens).toContain(`${forced} {`);
    expect(tokens).toMatch(
      /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme='light'\]\) \{/,
    );
    for (const name of ['mark-light', 'mark-dark']) {
      const block = utility(global, name);
      expect(block).toContain(`:where(${forced}) &`);
      expect(block).toContain('@media (prefers-color-scheme: dark)');
      expect(block).toContain(`:where(${system}) &`);
    }
    // Light shows by default and hides in dark; dark is hidden by default and shows in dark.
    const inDark = (name: string): string[] =>
      Array.from(
        utility(global, name).matchAll(/:where\(.*?\) & \{\s*display: (\w+);/g),
        (m) => m[1] ?? '',
      );
    expect(inDark('mark-light')).toEqual(['none', 'none']);
    expect(inDark('mark-dark')).toEqual(['block', 'block']);
    expect(utility(global, 'mark-dark')).toMatch(/^@utility mark-dark \{\s*display: none;/);
    expect(utility(global, 'mark-light')).not.toMatch(/^@utility mark-light \{\s*display: none;/);
  });
});

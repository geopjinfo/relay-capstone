// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
  'utf8',
);
const tokens = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/tokens.css'),
  'utf8',
);
const ruleOf = (selector: string): string => {
  const at = css.indexOf(`${selector} {`);
  if (at === -1) throw new Error(`no rule ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

// The screens built on the tokens without brand C's composition (D-1980).
describe('brand C composition (D-1980)', () => {
  it('REQ-303: a bare border is the --border hairline, not the text colour', () => {
    expect(ruleOf('::file-selector-button')).toMatch(/border-color:\s*var\(--border\)/);
    // Fields keep the stronger 3:1 edge (REQ-084).
    expect(ruleOf('  input')).toMatch(/border:\s*1px solid var\(--border-strong\)/);
  });

  it('REQ-302: body text is 14/20', () => {
    const body = ruleOf('  body');
    expect(body).toMatch(/font-size:\s*0\.875rem/);
    expect(body).toMatch(/line-height:\s*1\.25rem/);
  });

  it('REQ-302: table column heads are mono caps labels on the subtle band, sentence case in Simple view', () => {
    const head = ruleOf('  thead th');
    expect(head).toMatch(/font-family:\s*var\(--font-mono\)/);
    expect(head).toMatch(/text-transform:\s*uppercase/);
    expect(head).toMatch(/letter-spacing:\s*0\.06em/);
    expect(head).toMatch(/color:\s*var\(--fg-muted\)/);
    expect(head).toMatch(/background:\s*var\(--subtle\)/);
    const simple = ruleOf(":root[data-view='simple'] thead th");
    expect(simple).toMatch(/text-transform:\s*none/);
    expect(simple).toMatch(/font-family:\s*var\(--font-sans\)/);
  });

  it('REQ-303: links keep a thin tinted underline that goes solid on hover and focus', () => {
    const link = ruleOf('  a');
    expect(link).toMatch(/text-decoration:\s*underline/);
    expect(link).toMatch(/text-decoration-thickness:\s*1px/);
    expect(link).toMatch(
      /text-decoration-color:\s*color-mix\(in srgb, var\(--link\) 40%, transparent\)/,
    );
    expect(ruleOf('  a:focus-visible')).toMatch(/text-decoration-color:\s*currentColor/);
  });

  it('REQ-303: the main nav links carry no underline', () => {
    expect(ruleOf("  nav[aria-label='Main'] a")).toMatch(/text-decoration:\s*none/);
  });

  it('REQ-302: tables set 13/18 text, a step denser than the body', () => {
    const table = ruleOf('  table');
    expect(table).toMatch(/font-size:\s*0\.8125rem/);
    expect(table).toMatch(/line-height:\s*1\.125rem/);
  });

  it('REQ-303: a textarea keeps the 3:1 field edge, not the panel hairline', () => {
    expect(ruleOf('  textarea')).toMatch(/border-color:\s*var\(--border-strong\)/);
  });

  it('REQ-303: a hovered row takes half the selected tint, so it never reads as selected', () => {
    expect(ruleOf('  tbody tr:hover')).toMatch(
      /background:\s*color-mix\(in srgb, var\(--subtle\) 50%, transparent\)/,
    );
  });

  it('REQ-303: cards lift with the card elevation in light and keep a flat ring-free face in dark', () => {
    const values = [...tokens.matchAll(/--elevation-card:\s*([^;]+);/g)].map((m) => m[1]);
    expect(values[0]).toMatch(/^0 1px 2px rgb\(10 11 14 \/ 0\.06\)/);
    expect(values.slice(1)).toEqual(['none', 'none']);
    expect(css).toMatch(/--shadow-card:\s*var\(--elevation-card\);/);
  });
});

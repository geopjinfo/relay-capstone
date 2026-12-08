import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tryUrl, withTryLink } from '../../plugins/try-link.js';

const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
const TRY = 'https://demo.relay.example/console/#/try';

describe('"Try it" in the hero (REQ-486)', () => {
  it('REQ-486: with no trial named, the hero keeps its two calls to action and no marker', () => {
    expect(tryUrl({})).toBeNull();
    expect(tryUrl({ RELAY_SITE_TRY_URL: ' ' })).toBeNull();
    const out = withTryLink(html, null);
    expect(out).not.toContain('try-link');
    expect(out).not.toContain('Try it');
  });

  it('REQ-486: with a trial named, the hero links to its #/try page after See it run', () => {
    const out = withTryLink(html, tryUrl({ RELAY_SITE_TRY_URL: TRY }));
    const hero = /<p class="cta">([\s\S]*?)<\/p>/.exec(out)?.[1] ?? '';
    const labels = [...hero.matchAll(/>([^<>]+)<\/a\s*>/g)].map((m) => (m[1] ?? '').trim());
    expect(labels).toEqual(['See it run', 'Try it', 'Read the docs']);
    expect(hero).toContain(`<a class="btn-link" href="${TRY}">Try it</a>`);
  });

  it('REQ-486: refuses an address that is not an https #/try page', () => {
    for (const bad of [
      'http://demo.relay.example/console/#/try',
      'https://demo.relay.example/console/',
      'https://user:pw@demo.relay.example/console/#/try',
      'https://demo.relay.example/console/?x=1#/try',
      'javascript:alert(1)//#/try',
    ]) {
      expect(() => tryUrl({ RELAY_SITE_TRY_URL: bad }), bad).toThrow(/RELAY_SITE_TRY_URL/);
    }
  });
});

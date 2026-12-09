import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ABUSE_ADDRESS } from '../../src/legal.js';

const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
const repo = 'https://github.com/geopjinfo/relay-capstone';

function text(fragment: string): string {
  return fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function faq(id: string): { question: string; answer: string } {
  const body = new RegExp(`<div class="faq-item" id="${id}">([\\s\\S]*?)</div>`).exec(html)?.[1];
  return {
    question: text(/<h3>([\s\S]*?)<\/h3>/.exec(body ?? '')?.[1] ?? ''),
    answer: text(/<p>([\s\S]*?)<\/p>/.exec(body ?? '')?.[1] ?? ''),
  };
}

describe('FAQ and footer (REQ-402)', () => {
  it('REQ-402: answers the four questions people ask first, in order', () => {
    const ids = [...html.matchAll(/<div class="faq-item" id="([^"]+)">/g)].map((m) => m[1]);
    expect(ids).toEqual(['faq-crash', 'faq-ai', 'faq-data', 'faq-self-host']);
    expect(faq('faq-crash').question).toMatch(/server crashes/);
    expect(faq('faq-ai').question).toMatch(/AI go off script/);
    expect(faq('faq-data').question).toMatch(/Who sees my data/);
    expect(faq('faq-self-host').question).toMatch(/host it yourself/);
  });

  it('REQ-402: each answer leads with the plain answer and stays inside what Relay does', () => {
    expect(faq('faq-crash').answer).toMatch(/^The run picks up where it stopped\./);
    expect(faq('faq-crash').answer).toMatch(
      /a service that honours the key acted on it at most once/,
    );
    expect(faq('faq-ai').answer).toMatch(/^It can only choose from the options you set\./);
    expect(faq('faq-ai').answer).toMatch(/one more try/);
    expect(faq('faq-data').answer).toMatch(/^You do\./);
    expect(faq('faq-data').answer).toMatch(/your own Postgres/);
    expect(faq('faq-self-host').answer).toContain('docker compose up');
    // compose's api refuses to start without a strong token, so the answer says to set one.
    expect(faq('faq-self-host').answer).toMatch(/RELAY_DEMO_TOKEN .*docker compose up/);
    for (const id of ['faq-crash', 'faq-ai', 'faq-data', 'faq-self-host']) {
      expect(faq(id).answer.split(/(?<=\.)\s/).length, id).toBeLessThanOrEqual(4);
    }
  });

  it('REQ-402: the footer links docs, changelog, security and licence', () => {
    const foot = /<footer class="foot">([\s\S]*?)<\/footer>/.exec(html)?.[1] ?? '';
    const links = [...foot.matchAll(/<a href="([^"]+)"\s*>([^<]+)<\/a\s*>/g)].map((m) => [
      (m[2] ?? '').trim(),
      m[1] ?? '',
    ]);
    expect(Object.fromEntries(links)).toEqual({
      Docs: `${repo}#readme`,
      Changelog: `${repo}/blob/main/CHANGELOG.md`,
      Security: `${repo}/security`,
      Licence: `${repo}/blob/main/LICENSE`,
      // The legal pages and the abuse address (REQ-784), checked in site.test.ts.
      Terms: '/terms.html',
      Privacy: '/privacy.html',
      'Acceptable use': '/acceptable-use.html',
      [ABUSE_ADDRESS]: `mailto:${ABUSE_ADDRESS}`,
    });
    expect(text(foot)).toContain('Apache-2.0');
  });
});

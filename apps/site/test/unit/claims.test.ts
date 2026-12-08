// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../../console/src/copy/copy.js';

// jsdom can't read files by import.meta.url, so find the page from the repo root.
function page(): Document {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, 'apps', 'site', 'index.html');
    if (existsSync(file)) {
      return new DOMParser().parseFromString(readFileSync(file, 'utf8'), 'text/html');
    }
    if (dirname(dir) === dir) throw new Error('apps/site/index.html not found');
  }
}

const READABLE = ['alt', 'aria-label', 'title', 'placeholder'];

/** Every string the page shows or reads out: text, readable attributes and the head's copy. */
function strings(doc: Document): string[] {
  const out: string[] = [doc.title];
  for (const meta of doc.querySelectorAll('meta[name="description"], meta[property^="og:"]')) {
    out.push(meta.getAttribute('content') ?? '');
  }
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if (n.parentElement?.closest('script, style') !== null) continue;
    out.push(n.textContent ?? '');
  }
  for (const el of doc.body.querySelectorAll('*')) {
    for (const name of READABLE) {
      const value = el.getAttribute(name);
      if (value !== null) out.push(value);
    }
  }
  return out.map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s !== '');
}

describe('landing page claims (REQ-307, G7h)', () => {
  it('REQ-307: every string on the landing page passes the claims check', () => {
    const found = strings(page()).flatMap((s) => claimProblems(s).map((why) => `${s}: ${why}`));
    expect(found).toEqual([]);
  });

  it('REQ-307: the page check reads text, readable attributes and the head', () => {
    const doc = new DOMParser().parseFromString(
      '<html><head><title>T</title><meta name="description" content="D"></head>' +
        '<body><p>Body <b>bold</b></p><img alt="Alt"><button aria-label="Label"></button>' +
        '<script>const x = "!";</script></body></html>',
      'text/html',
    );
    expect(strings(doc)).toEqual(['T', 'D', 'Body', 'bold', 'Alt', 'Label']);
  });
});

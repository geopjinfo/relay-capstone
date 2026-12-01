import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoDir = fileURLToPath(new URL('../../../../', import.meta.url));
const html = readFileSync(join(repoDir, 'apps/site/index.html'), 'utf8');
const REPO = 'https://github.com/geopjinfo/relay-capstone';
const section = /<section class="trust"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

function items(): { id: string; body: string }[] {
  return [...section.matchAll(/<li id="([^"]+)">([\s\S]*?)<\/li>/g)].map((m) => ({
    id: m[1] ?? '',
    body: m[2] ?? '',
  }));
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\- ]/g, '')
    .replace(/ /g, '-');
}

/** The repo file and anchor a link points at, checked against the file as it is now. */
function target(href: string): { file: string; anchor: string } {
  const m =
    /^https:\/\/github\.com\/geopjinfo\/relay-capstone(?:\/blob\/main\/([^#]+))?#?(.*)$/.exec(href);
  if (m === null) throw new Error(`not a repo link: ${href}`);
  return { file: m[1] ?? 'README.md', anchor: m[2] ?? '' };
}

describe('trust and security (REQ-397)', () => {
  it('REQ-397: names the audit log, roles, secrets, the SSRF guard, self-hosting and Postgres', () => {
    expect(items().map((i) => i.id)).toEqual([
      'trust-audit',
      'trust-roles',
      'trust-secrets',
      'trust-ssrf',
      'trust-self-hosted',
      'trust-postgres',
    ]);
  });

  it('REQ-397: each line links to the doc that proves it, and the anchor exists', () => {
    for (const item of items()) {
      const links = [...item.body.matchAll(/<a\s+href="([^"]+)"/g)].map((m) => m[1] ?? '');
      expect(links, item.id).toHaveLength(1);
      const { file, anchor } = target(links[0] ?? '');
      const path = join(repoDir, file);
      expect(existsSync(path), `${item.id}: ${file}`).toBe(true);
      if (anchor !== '') {
        const headings = [...readFileSync(path, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map((h) =>
          slug(h[1] ?? ''),
        );
        expect(headings, `${item.id}: #${anchor}`).toContain(anchor);
      }
    }
    expect(section).toContain(`${REPO}/blob/main/docs/architecture/threat-model.md`);
  });

  it('REQ-397: says which protections need the production profile', () => {
    expect(section.replace(/\s+/g, ' ')).toMatch(/part of the production profile/);
    expect(section).not.toMatch(/never (be )?hacked|unbreakable|bank-grade|military-grade/i);
    const flat = section.replace(/\s+/g, ' ');
    // The webhook shared secret lives in the definition, so only the store's values are sealed.
    expect(flat).toMatch(/Values in the secrets store are never kept in plain text/);
    expect(flat).not.toMatch(/Every action is written/);
  });
});

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OG_SIZE, ogCard, seo, siteUrl } from '../../plugins/seo.js';
import { siteConfig } from '../../vite.config.js';

const siteDir = fileURLToPath(new URL('../..', import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'relay-site-seo-'));
const ORIGIN = 'https://relay.example.org';
let html = '';

beforeAll(async () => {
  await build({
    ...siteConfig,
    plugins: [seo(ORIGIN)],
    root: siteDir,
    configFile: false,
    logLevel: 'silent',
    build: { ...siteConfig.build, outDir, emptyOutDir: true },
  });
  html = readFileSync(join(outDir, 'index.html'), 'utf8');
}, 120_000);

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

function meta(property: string): string | undefined {
  return new RegExp(`<meta property="${property}" content="([^"]+)"`).exec(html)?.[1];
}

describe('performance and SEO (REQ-400)', () => {
  it('REQ-400: title, description, canonical and Open Graph tags use the absolute origin', () => {
    const title = /<title>([^<]+)<\/title>/.exec(html)?.[1] ?? '';
    const description = /<meta\s+name="description"\s+content="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(title.length).toBeGreaterThan(10);
    expect(title.length).toBeLessThanOrEqual(70);
    expect(description.length).toBeGreaterThan(50);
    expect(description.length).toBeLessThanOrEqual(200);
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/">`);
    expect(meta('og:url')).toBe(`${ORIGIN}/`);
    expect(meta('og:title')).toBe(title);
    expect(meta('og:description')).toBe(description);
    expect(meta('og:image')).toBe(`${ORIGIN}/og.png`);
    expect(meta('og:image:width')).toBe('1200');
    expect(meta('og:image:height')).toBe('630');
    expect(meta('og:image:alt')).toBeTruthy();
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
  });

  it('REQ-400: the Open Graph image is a 1200x630 PNG built at compile time', () => {
    const png = readFileSync(join(outDir, 'og.png'));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(OG_SIZE.width);
    expect(png.readUInt32BE(20)).toBe(OG_SIZE.height);
    expect(png.length).toBeLessThan(100_000);
    // Drawn, not copied: the same bytes every build.
    expect(ogCard().equals(png)).toBe(true);
  });

  it('REQ-400: robots allows everything and points at a sitemap of the one page', () => {
    expect(readFileSync(join(outDir, 'robots.txt'), 'utf8')).toBe(
      `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    );
    const sitemap = readFileSync(join(outDir, 'sitemap.xml'), 'utf8');
    expect(sitemap).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([`${ORIGIN}/`]);
  });

  it('REQ-400: the hero face is preloaded, and the page weighs under 400 KB besides the demo script', () => {
    const preload =
      /<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin>/.exec(html);
    expect(preload?.[1]).toMatch(/^\/assets\/ibm-plex-sans-latin-wght-normal-[\w-]+\.woff2$/);
    const files = readdirSync(join(outDir, 'assets'));
    // The demo's script has its own 30 KB gzip cap (REQ-392), held in site.test.ts.
    expect(files.filter((f) => f.endsWith('.js'))).toHaveLength(1);
    // Everything else a first visit could fetch: the page, its stylesheet and every font face.
    const bytes =
      statSync(join(outDir, 'index.html')).size +
      files
        .filter((f) => !f.endsWith('.js'))
        .reduce((sum, f) => sum + statSync(join(outDir, 'assets', f)).size, 0);
    expect(bytes).toBeLessThan(400 * 1024);
  });

  it('REQ-400: RELAY_SITE_URL must be a bare http(s) origin', () => {
    expect(siteUrl({})).toBe('http://127.0.0.1:8085');
    expect(siteUrl({ RELAY_SITE_URL: 'https://relay.example.org' })).toBe(ORIGIN);
    for (const bad of [
      'relay.example.org',
      'ftp://x.org',
      'https://x.org/site',
      'https://x.org/?a=1',
      'https://x.org/#top',
      'https://x.org#',
      'https://user:pass@x.org',
    ]) {
      expect(() => siteUrl({ RELAY_SITE_URL: bad }), bad).toThrow(/RELAY_SITE_URL/);
    }
  });

  it('REQ-486: an empty RELAY_SITE_URL builds with the local origin, as a host sends unset build arguments', () => {
    expect(siteUrl({ RELAY_SITE_URL: '' })).toBe('http://127.0.0.1:8085');
    expect(siteUrl({ RELAY_SITE_URL: '  ' })).toBe('http://127.0.0.1:8085');
  });
});

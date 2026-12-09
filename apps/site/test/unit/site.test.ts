import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP_STRICT } from '../../../api/src/console.js';
import { ABUSE_ADDRESS, LEGAL_PAGES } from '../../src/legal.js';
import { siteConfig } from '../../vite.config.js';

const siteDir = fileURLToPath(new URL('../..', import.meta.url));
const repoDir = join(siteDir, '../..');
const outDir = mkdtempSync(join(tmpdir(), 'relay-site-'));
let html = '';
let assets: string[] = [];

beforeAll(async () => {
  await build({
    ...siteConfig,
    root: siteDir,
    configFile: false,
    logLevel: 'silent',
    build: { ...siteConfig.build, outDir, emptyOutDir: true },
  });
  html = readFileSync(join(outDir, 'index.html'), 'utf8');
  assets = readdirSync(join(outDir, 'assets'));
}, 120_000);

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe('site app (REQ-390)', () => {
  it('REQ-390: builds static HTML and one stylesheet, with only the demo script', () => {
    expect(html).toMatch(/<h1[^>]*>Every run finishes, and you can show how\.<\/h1>/);
    // The one script is the demo's (REQ-392): an external module, so deferred and CSP-safe.
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatch(
      /^<script type="module" crossorigin src="\/assets\/index-[\w-]+\.js">$/,
    );
    expect(html).not.toMatch(/<script\b[^>]*>[^<]+<\/script>/);
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(assets.filter((f) => f.endsWith('.css'))).toHaveLength(1);
    expect(assets.filter((f) => f.endsWith('.js'))).toHaveLength(1);
  });

  it('REQ-392: the demo script stays under 30 KB gzip and pulls in nothing but motion/mini', () => {
    const [script = ''] = assets.filter((f) => f.endsWith('.js'));
    const code = readFileSync(join(outDir, 'assets', script));
    expect(gzipSync(code).length).toBeLessThan(30 * 1024);
    // The recorder and the simulator are test-only; the page ships the recording alone.
    expect(code.toString()).not.toMatch(/node_catalog|@relay\/sandbox|loadCatalogs/);
  });

  it('REQ-390: everything the page loads is a same-origin file, never data: or another host', () => {
    // Links to the docs may leave the site; resources (stylesheets, images, fonts) never do.
    // A canonical link names the page's own address; it fetches nothing.
    for (const m of html.matchAll(
      /<(?:link|img|script|source|iframe)\b(?![^>]*rel="canonical")[^>]*\s(?:src|href|srcset)="([^"]+)"/g,
    )) {
      // Hashed build output, a console screenshot copied from public/ (REQ-398), or a template
      // thumbnail the showcase plugin copies from templates/ (REQ-395).
      expect(m[1]).toMatch(/^\/(assets|shots|templates)\/[^/\s,]+$/);
      expect(existsSync(join(outDir, m[1] ?? '')), m[1]).toBe(true);
    }
    const css = assets
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    const urls = [...css.matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1] ?? '');
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\/assets\/[^/]+\.woff2$/);
    for (const url of urls) expect(assets).toContain(url.replace('/assets/', ''));
  });

  it('REQ-395: every template card’s thumbnail ships beside the page', () => {
    const images = [...html.matchAll(/\ssrc="\/templates\/([a-z0-9_-]+)\.svg"/g)].map(
      (m) => m[1] ?? '',
    );
    expect(images.length).toBeGreaterThan(20);
    for (const id of images) {
      expect(readFileSync(join(outDir, 'templates', `${id}.svg`), 'utf8')).toMatch(/^<svg /);
    }
  });

  it('REQ-390: uses the console tokens, so the brand is the same', () => {
    const css = assets
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    const consoleTokens = readFileSync(join(repoDir, 'apps/console/src/styles/tokens.css'), 'utf8');
    const tokens = [...consoleTokens.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6});/g)];
    expect(tokens.length).toBeGreaterThan(20);
    for (const m of tokens) {
      const name = m[1] ?? '';
      const hex = m[2] ?? '';
      // The minifier writes #ffffff as #fff, so either spelling is the same colour.
      const short = /^#(.)\1(.)\2(.)\3$/.exec(hex);
      const forms = [
        hex,
        ...(short === null ? [] : [`#${short[1] ?? ''}${short[2] ?? ''}${short[3] ?? ''}`]),
      ];
      expect(
        forms.some((f) => css.includes(`${name}:${f}`)),
        `${name}: ${hex}`,
      ).toBe(true);
    }
  });

  it('REQ-390: Caddy sends the console strict CSP, sets no cookie and serves only the build', () => {
    // Comments may talk about cookies; the directives must not set one.
    const caddy = readFileSync(join(siteDir, 'Caddyfile'), 'utf8').replace(/#.*$/gm, '');
    expect(caddy).toContain(`Content-Security-Policy "${CONSOLE_CSP_STRICT}"`);
    expect(caddy).not.toMatch(/Set-Cookie|cookie/i);
    expect(caddy).toMatch(/root \* \/srv/);
    expect(caddy).toMatch(/file_server/);
    expect(caddy).not.toMatch(/reverse_proxy/);
    expect(caddy).toMatch(/X-Content-Type-Options nosniff/);
    expect(caddy).toMatch(/Referrer-Policy no-referrer/);
    expect(caddy).toMatch(/Cross-Origin-Opener-Policy same-origin/);
    expect(caddy).toMatch(/-Server/);
    expect(caddy).toMatch(/admin off/);
    expect(caddy).toMatch(/header @hashed Cache-Control "public, max-age=31536000, immutable"/);
    // Every feature the page doesn't use is closed, and no retired feature name is sent.
    const policy = /Permissions-Policy "([^"]+)"/.exec(caddy)?.[1] ?? '';
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb', 'autoplay']) {
      expect(policy).toContain(`${feature}=()`);
    }
    expect(policy).not.toContain('interest-cohort');
    // Error answers carry the same headers: handle_errors imports the shared set.
    expect(caddy).toMatch(/handle_errors \{\s*import headers/);
    expect(caddy).toMatch(/:8080 \{\s*import headers/);
  });

  it('REQ-390: compose runs it only with --profile site, from pinned images', () => {
    const compose = readFileSync(join(repoDir, 'compose.yaml'), 'utf8');
    const start = compose.indexOf('\n  site:\n');
    expect(start).toBeGreaterThan(-1);
    const rest = compose.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const service = next === -1 ? rest : rest.slice(0, next + 1);
    expect(service).toMatch(/profiles: \["site"\]/);
    expect(service).toMatch(/dockerfile: apps\/site\/Dockerfile/);
    expect(service).toMatch(/127\.0\.0\.1:8085:8080/);
    expect(service).toMatch(/<<: \*app/);
    const dockerfile = readFileSync(join(siteDir, 'Dockerfile'), 'utf8');
    for (const m of dockerfile.matchAll(/^ARG [A-Z_]+_IMAGE=(\S+)$/gm)) {
      expect(m[1]).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    }
  });

  it('REQ-485: the site image carries LICENSE, NOTICE and THIRD_PARTY_NOTICES.md', () => {
    const dockerfile = readFileSync(join(siteDir, 'Dockerfile'), 'utf8');
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(runtime).toContain(
      'COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/',
    );
  });
});

describe('legal pages (REQ-784)', () => {
  const built = (path: string): string => readFileSync(join(outDir, path), 'utf8');
  const mailto = `<a href="mailto:${ABUSE_ADDRESS}">${ABUSE_ADDRESS}</a>`;

  it.each(LEGAL_PAGES.map((p) => [p.path, p] as const))(
    'REQ-784: %s builds with its title, version and date, and loads nothing but the stylesheet',
    (path, page) => {
      const doc = built(path);
      expect(doc).toMatch(new RegExp(`<h1[^>]*>${page.title}</h1>`));
      expect(doc).toContain(`Version ${page.version}`);
      expect(doc).toContain(`<time datetime="${page.version}">`);
      expect(doc).not.toMatch(/<script\b|<style\b|\sstyle=|\son[a-z]+=/);
      // A short footer links the other two, so a reader never has to go back to the landing page.
      for (const other of LEGAL_PAGES) expect(doc).toContain(`href="${other.path}"`);
      expect(doc).toContain(mailto);
    },
  );

  it('REQ-784: the landing page footer links each legal page and the abuse address', () => {
    const footer = /<footer class="foot">([\s\S]*?)<\/footer>/.exec(html)?.[1] ?? '';
    for (const page of LEGAL_PAGES) {
      expect(footer).toMatch(new RegExp(`<a href="${page.path}">${page.label}</a>`));
    }
    expect(footer).toContain(mailto);
  });

  it('REQ-784: the acceptable use page says where to report abuse', () => {
    const main = /<main[\s\S]*?<\/main>/.exec(built('acceptable-use.html'))?.[0] ?? '';
    expect(main).toContain(mailto);
  });

  it('REQ-784: one version per document, in the shape REQ-727 stores at sign-up', () => {
    expect(LEGAL_PAGES.map((p) => p.id)).toEqual(['terms', 'privacy', 'acceptable-use']);
    for (const page of LEGAL_PAGES) expect(page.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ABUSE_ADDRESS).toBe('abuse@georgepj.me');
  });
});

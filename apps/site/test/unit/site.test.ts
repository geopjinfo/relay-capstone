import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP_STRICT } from '../../../api/src/console.js';
import { OIDC_PRESETS } from '../../../api/src/lib/oidc-presets.js';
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
  const footerOf = (doc: string): string =>
    /<footer class="foot">([\s\S]*?)<\/footer>/.exec(doc)?.[1] ?? '';
  // The words a reader sees in a page's main column, tags dropped and spaces collapsed.
  const prose = (path: string): string =>
    (/<main[\s\S]*?<\/main>/.exec(built(path))?.[0] ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ');
  const source = (path: string): string => readFileSync(join(repoDir, path), 'utf8');

  it.each(LEGAL_PAGES.map((p) => [p.path, p] as const))(
    'REQ-784: %s builds with its title, version and date, and loads nothing but its own files',
    (path, page) => {
      const doc = built(path);
      expect(doc).toMatch(new RegExp(`<h1[^>]*>${page.title}</h1>`));
      expect(doc).toContain(`Version ${page.version}`);
      expect(doc).toContain(`<time datetime="${page.version}">`);
      // The strict CSP allows no inline script or style and nothing from another origin.
      expect(doc).not.toMatch(/<script\b|<style\b|\sstyle=|\son[a-z]+=/);
      // Every file the page loads is its own; a canonical link names the page and loads nothing.
      const loads = [...doc.matchAll(/<(?:link|img|script)\b[^>]*>/g)]
        .map((m) => m[0])
        .filter((tag) => !/rel="canonical"/.test(tag));
      for (const tag of loads) expect(tag, tag).toMatch(/\s(?:href|src)="\/(?!\/)/);
    },
  );

  it.each(LEGAL_PAGES.map((p) => [p.path, p] as const))(
    "REQ-784: %s's footer links all three pages, marks itself current and shows the abuse address",
    (path, page) => {
      const footer = footerOf(built(path));
      const links = [...footer.matchAll(/<a href="([^"]+)"( aria-current="page")?>([^<]+)<\/a>/g)];
      expect(links.map((m) => [m[1], m[3], m[2] !== undefined])).toEqual([
        ...LEGAL_PAGES.map((p) => [p.path, p.label, p.id === page.id]),
        [`mailto:${ABUSE_ADDRESS}`, ABUSE_ADDRESS, false],
      ]);
      expect(footer).toContain('<nav aria-label="Footer">');
    },
  );

  it('REQ-784: the Caddyfile sends the strict CSP on every path, legal pages included', () => {
    const caddy = readFileSync(join(siteDir, 'Caddyfile'), 'utf8').replace(/#.*$/gm, '');
    const site = /:8080 \{([\s\S]*)\}\s*$/.exec(caddy)?.[1] ?? '';
    // The header set is imported at the top of the one site block, not under a path matcher.
    expect(site).toMatch(/^\s*import headers\n/);
    // The CSP belongs to the imported (headers) snippet, not to some other block of the file.
    const snippet = /^\(headers\) \{\n([\s\S]*?)\n\}$/m.exec(caddy)?.[1] ?? '';
    expect(snippet).toContain(`Content-Security-Policy "${CONSOLE_CSP_STRICT}"`);
  });

  it('REQ-784: the landing page footer links each legal page and the abuse address', () => {
    const footer = footerOf(html);
    for (const page of LEGAL_PAGES) {
      expect(footer).toMatch(new RegExp(`<a href="${page.path}">${page.label}</a>`));
    }
    expect(footer).toContain(mailto);
  });

  it('REQ-784: the acceptable use page says where to report abuse', () => {
    const main = /<main[\s\S]*?<\/main>/.exec(built('acceptable-use.html'))?.[0] ?? '';
    expect(main).toContain(mailto);
  });

  it('REQ-784: the terms name an individual operator, no warranty and no service level', () => {
    const terms = prose('terms.html');
    expect(terms).toContain('George Joseph runs it, as an individual');
    expect(terms).toContain('there is no company behind it');
    expect(terms).toContain('There is no service level');
    expect(terms).toContain('without warranty of any kind');
    expect(terms).toMatch(/Don’t run production workloads/);
    expect(terms).toMatch(/Don’t send it sensitive personal data/);
  });

  it('REQ-784: the privacy notice lists every cookie the api sets, and no other', () => {
    // Every cookie name in the api and contract sources, so a new cookie anywhere fails here.
    const files = ['apps/api/src', 'packages/contract/src'].flatMap((dir) =>
      readdirSync(join(repoDir, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(dir, f)),
    );
    expect(files.length).toBeGreaterThan(50);
    const set = new Set(
      files.flatMap((f) =>
        [...source(f).matchAll(/['"`](__Host-relay_\w+)['"`]/g)].map((m) => m[1]),
      ),
    );
    const listed = new Set([...prose('privacy.html').matchAll(/__Host-\w+/g)].map((m) => m[0]));
    expect(set.size).toBe(7);
    expect(listed).toEqual(set);
  });

  it('REQ-784, REQ-722: the sign-in providers named are the OIDC presets and personal Google and GitHub', () => {
    const names: Record<(typeof OIDC_PRESETS)[number], string> = {
      google: 'Google',
      entra: 'Microsoft Entra ID',
      okta: 'Okta',
    };
    const privacy = prose('privacy.html');
    for (const preset of OIDC_PRESETS) expect(privacy).toContain(names[preset]);
    // Personal Google and GitHub sign-in (REQ-722) keeps the account id and verified email.
    expect(privacy).toMatch(
      /Google or\s+GitHub account, it keeps that account’s id and its verified email/,
    );
    expect(privacy).not.toMatch(/GitHub login/i);
  });

  it('REQ-784: the request log statement matches what the api logs', () => {
    expect(source('apps/api/src/app.ts')).toMatch(/ip: request\.ip/);
    expect(source('apps/api/src/observability/security-events.ts')).toMatch(/client_ip: req\.ip/);
    const privacy = prose('privacy.html');
    expect(privacy).toMatch(/Request logs: [^.]*client IP address/);
    expect(privacy).toMatch(/Security events[^.]*client IP address/);
  });

  it("REQ-784: AI steps are said to use the operator's model key, and prompt capture is listed", () => {
    // The worker can't start without the operator's key, so no page may say it is never used.
    expect(source('apps/worker/src/config.ts')).toMatch(/AI_API_KEY: z\.string\(\)\.min\(1\)/);
    for (const page of LEGAL_PAGES) {
      expect(prose(page.path.slice(1)), page.path).not.toMatch(/key is never used/);
    }
    expect(prose('privacy.html')).toContain('the operator’s own model key');
    expect(prose('terms.html')).toContain('using the operator’s model key');
    expect(prose('privacy.html')).toMatch(/prompt capture is off by default/);
  });

  it('REQ-784: the page counting statement names every field the analytics log keeps', () => {
    const on = readFileSync(join(siteDir, 'analytics/on.caddy'), 'utf8');
    for (const field of ['remote_ip', 'client_ip', 'headers', 'host']) {
      expect(on).toContain(`request>${field} delete`);
    }
    expect(prose('privacy.html')).toContain(
      'the time, how long the answer took, the method, the path without its query string and the status',
    );
  });

  it('REQ-784: controls not built yet are named as planned', () => {
    const privacy = prose('privacy.html');
    const planned = /Planned, not built yet (.*?) Your choices/.exec(privacy)?.[1] ?? '';
    for (const control of [
      'data export',
      'account deletion',
      'terms you accepted',
      'support access',
    ]) {
      expect(planned).toContain(control);
    }
    expect(privacy).not.toMatch(/From the account settings you can/);
    expect(privacy).not.toMatch(/7-day grace period/);
  });

  it("REQ-784: sessions keep the browser's user agent, and the notice says so", () => {
    expect(source('packages/db/migrations/0007_local_login.sql')).toMatch(
      /CREATE TABLE sessions \((?:(?!\n\);)[\s\S])*\n\s+user_agent\s+text\b/,
    );
    expect(source('apps/api/src/routes/auth-routes.ts')).toMatch(/req\.headers\['user-agent'\]/);
    expect(source('apps/api/src/services/login-service.ts')).toMatch(
      /userAgent: opts\.userAgent\?\.slice\(0, MAX_USER_AGENT\)/,
    );
    expect(prose('privacy.html')).toMatch(/Sign-in sessions: [^.]*your browser’s user agent/);
  });

  it('REQ-784: a password account keeps a TOTP secret, encrypted under a secrets key, and the notice says so', () => {
    expect(source('packages/db/migrations/0007_local_login.sql')).toMatch(
      /CREATE TABLE user_credentials \((?:(?!\n\);)[\s\S])*\n\s+totp_secret\s+bytea\b/,
    );
    expect(source('packages/db/migrations/0032_sealed_totp.sql')).toMatch(
      /ADD COLUMN totp_sealed bytea/,
    );
    // Created with every password account, and sealed only when a KEK is configured.
    expect(source('apps/api/src/services/user-admin-service.ts')).toMatch(
      /totp: vault\.seal\(userId, secret\)/,
    );
    expect(source('apps/api/src/lib/totp-vault.ts')).toMatch(
      /if \(sealer === null\) return \{ kind: 'raw', secret \}/,
    );
    const privacy = prose('privacy.html');
    expect(privacy).toMatch(
      /Your account: [^.]*the secret behind your authenticator app’s one-time codes/,
    );
    // Or set up later from the account page (REQ-725), sealed the same way.
    expect(source('apps/api/src/services/totp-enrolment-service.ts')).toMatch(
      /deps\.vault\.seal\(user\.id, secret\)/,
    );
    expect(privacy).toMatch(
      /second factor is set up when a password account is created, or later from your account page, and the secret is encrypted when the install has a secrets key configured/,
    );
    expect(privacy).not.toMatch(/no second factor|no two-factor/i);
  });

  it("REQ-784: prompt capture is described as each workspace's own switch, as the gateway decides it", () => {
    expect(source('apps/prism-lite/src/services/gateway-service.ts')).toMatch(
      /each workspace's own switch decides, so one workspace can't turn on another's capture/,
    );
    const privacy = prose('privacy.html');
    expect(privacy).toMatch(
      /Each workspace has its own switch, which an owner or admin of that workspace sets/,
    );
    expect(privacy).toMatch(/up to 30/);
    expect(privacy).not.toMatch(/one switch for the whole AI gateway/);
  });

  it('REQ-784: one version per document, as a date', () => {
    expect(LEGAL_PAGES.map((p) => p.id)).toEqual(['terms', 'privacy', 'acceptable-use']);
    for (const page of LEGAL_PAGES) expect(page.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

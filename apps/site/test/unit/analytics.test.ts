import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';
import { render, tally } from '../../analytics/tally.js';
import { CTAS, HIT_PATH, addPings, analytics, siteAnalytics } from '../../plugins/analytics.js';
import { seo } from '../../plugins/seo.js';
import { siteConfig } from '../../vite.config.js';

const siteDir = fileURLToPath(new URL('../..', import.meta.url));
const repoDir = join(siteDir, '../..');
const read = (path: string): string => readFileSync(join(siteDir, path), 'utf8');
const directives = (path: string): string => read(path).replace(/#.*$/gm, '');

async function built(enabled: boolean): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), 'relay-site-analytics-'));
  try {
    await build({
      ...siteConfig,
      plugins: [seo('http://127.0.0.1'), analytics(enabled)],
      root: siteDir,
      configFile: false,
      logLevel: 'silent',
      build: { ...siteConfig.build, outDir, emptyOutDir: true },
    });
    return readFileSync(join(outDir, 'index.html'), 'utf8');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

let off = '';
let on = '';
beforeAll(async () => {
  [off, on] = await Promise.all([built(false), built(true)]);
}, 120_000);

const pings = (html: string): string[] =>
  [...html.matchAll(/\sping="([^"]*)"/g)].map((m) => m[1] ?? '');

describe('site analytics switch (REQ-403)', () => {
  it('REQ-403: is off by default and only "on" or "off" is accepted', () => {
    expect(siteAnalytics({})).toBe(false);
    expect(siteAnalytics({ RELAY_SITE_ANALYTICS: 'off' })).toBe(false);
    expect(siteAnalytics({ RELAY_SITE_ANALYTICS: 'on' })).toBe(true);
    expect(() => siteAnalytics({ RELAY_SITE_ANALYTICS: 'yes' })).toThrow(/must be "on" or "off"/);
  });

  it('REQ-403: off, the built page sends nothing extra', () => {
    expect(pings(off)).toEqual([]);
    expect(off).not.toMatch(/\/hit\//);
  });

  it('REQ-403: on, each call to action pings a same-origin path and analytics adds no script', () => {
    expect(pings(on).sort()).toEqual(CTAS.map((cta) => `/hit/cta/${cta}`).sort());
    // The page's own demo bundle (REQ-392) is the only script, the same with analytics on or off.
    const scripts = (html: string): string[] =>
      [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0].replace(/-[\w-]+\.js/, '.js'));
    expect(scripts(on)).toEqual(scripts(off));
    expect(on).not.toMatch(/<script\b[^>]*>[^<]+<\/script>/);
    expect(on).not.toMatch(/\son[a-z]+=/);
    expect(on).not.toMatch(/cookie|localStorage|sessionStorage/i);
  });

  it('REQ-403: a mislabelled, repeated or missing call to action fails the build', () => {
    const page = CTAS.map((cta) => `<a href="/" data-cta="${cta}">x</a>`).join('');
    expect(addPings(page, true)).toContain('ping="/hit/cta/nav-docs"');
    expect(() => addPings(`${page}<a data-cta="footer">x</a>`, true)).toThrow(/known/);
    expect(() => addPings(`${page}<a data-cta="nav-docs">x</a>`, false)).toThrow(/twice/);
    expect(() => addPings('<a data-cta="nav-docs">x</a>', false)).toThrow(/no link carries/);
  });
});

describe('site analytics on the server (REQ-403)', () => {
  it('REQ-403: Caddy imports the analytics file named by the switch, off by default', () => {
    expect(directives('Caddyfile')).toMatch(
      /import \/etc\/caddy\/analytics\/\{\$RELAY_SITE_ANALYTICS:off\}\.caddy/,
    );
    // Off means no access log at all and no hit endpoint.
    expect(directives('analytics/off.caddy').trim()).toBe('');
  });

  it('REQ-403: on, it logs only page loads and pings, skips DNT and GPC, and keeps no identifier', () => {
    const on = directives('analytics/on.caddy');
    expect(on).toMatch(/respond @cta 204/);
    expect(on).toMatch(/log_skip @untracked/);
    expect(on).toMatch(/@dnt header DNT 1\s+log_skip @dnt/);
    expect(on).toMatch(/@gpc header Sec-GPC 1\s+log_skip @gpc/);
    for (const field of [
      'request>remote_ip',
      'request>remote_port',
      'request>client_ip',
      'request>headers',
      'request>tls',
      'resp_headers',
      'user_id',
    ]) {
      expect(on).toMatch(new RegExp(`${field} delete`));
    }
    expect(on).toMatch(/request>uri regexp \\\?\.\*\$ ""/);
    expect(on).not.toMatch(/cookie|reverse_proxy|Content-Security-Policy/i);
  });

  it("REQ-403: on, the hit route takes a POST to one of the page's calls to action only", () => {
    const on = directives('analytics/on.caddy');
    const block = (name: string): string => {
      const open = on.indexOf(`@${name} {`);
      if (open < 0) return '';
      let depth = 0;
      for (let i = on.indexOf('{', open); i < on.length; i += 1) {
        if (on[i] === '{') depth += 1;
        if (on[i] === '}') depth -= 1;
        if (depth === 0) return on.slice(open, i + 1);
      }
      return '';
    };
    // One method and the exact raw targets, so a stray name, method, spelling or long path is
    // never answered 204 or logged (the path matcher alone ignores case and cleans the path).
    const exact = `{method} == 'POST' && {http.request.orig_uri} in [${CTAS.map((cta) => `'${HIT_PATH}${cta}'`).join(', ')}]`;
    const cta = /^@cta expression `(.*)`$/m.exec(on)?.[1];
    expect(cta).toBe(exact);
    expect(on).not.toMatch(/\/hit\/cta\/\*/);
    expect(on).not.toMatch(/^\s*path \/hit\/cta\//m);
    expect(block('stray')).toMatch(/path \/hit\/\*/);
    expect(block('stray')).toContain(`not expression \`${exact}\``);
    expect(on).toMatch(/respond @stray 404/);
    expect(block('untracked')).toContain(
      `not expression \`({method} == 'GET' && ({http.request.orig_uri} in ['/', '/index.html'] || {http.request.orig_uri}.startsWith('/?') || {http.request.orig_uri}.startsWith('/index.html?'))) || (${exact})\``,
    );
  });

  it('REQ-403: the image and compose default to off, and one value drives the build and Caddy', () => {
    const docker = read('Dockerfile');
    expect(docker.match(/ARG RELAY_SITE_ANALYTICS=off/g)).toHaveLength(2);
    expect(docker).toMatch(/RELAY_SITE_ANALYTICS="\$RELAY_SITE_ANALYTICS"/);
    expect(docker).toMatch(/ENV RELAY_SITE_ANALYTICS=\$\{RELAY_SITE_ANALYTICS\}/);
    expect(docker).toMatch(
      /analytics\/on\.caddy apps\/site\/analytics\/off\.caddy \/etc\/caddy\/analytics\//,
    );
    const compose = readFileSync(join(repoDir, 'compose.yaml'), 'utf8');
    expect(compose).toMatch(/RELAY_SITE_ANALYTICS: \$\{RELAY_SITE_ANALYTICS:-off\}/);
  });
});

const access = (ts: number, method: string, uri: string, status: number): string =>
  JSON.stringify({
    level: 'info',
    ts,
    logger: 'http.log.access.log0',
    msg: 'handled request',
    request: { method, uri },
    status,
  });

// 2026-12-07T23:59:59Z and two seconds later, so the two land on different UTC days.
const LATE = 1796687999;
const NEXT = LATE + 2;

describe('site analytics tally (REQ-403)', () => {
  it('REQ-403: counts page views and call-to-action clicks per UTC day', () => {
    const result = tally([
      access(LATE, 'GET', '/', 200),
      `site-1  | ${access(LATE, 'GET', '/index.html', 200)}`,
      access(LATE, 'POST', '/hit/cta/hero-docs', 204),
      access(NEXT, 'GET', '/', 200),
      access(NEXT, 'POST', '/hit/cta/nav-source', 204),
      access(NEXT, 'POST', '/hit/cta/nav-source', 204),
    ]);
    expect(result.skipped).toBe(0);
    expect(result.days.map((d) => [d.day, d.views])).toEqual([
      ['2026-12-07', 2],
      ['2026-12-08', 1],
    ]);
    expect(result.days[0]?.clicks['hero-docs']).toBe(1);
    expect(result.days[1]?.clicks['nav-source']).toBe(2);
    expect(result.days[1]?.clicks['hero-docs']).toBe(0);
  });

  it('REQ-403: ignores assets, errors, unknown names, wrong methods and Caddy start-up lines', () => {
    const result = tally([
      access(LATE, 'GET', '/assets/site-1a2b.css', 200),
      access(LATE, 'GET', '/', 304),
      access(LATE, 'GET', '/hit/cta/hero-docs', 204),
      access(LATE, 'POST', '/hit/cta/made-up', 204),
      JSON.stringify({ level: 'info', ts: LATE, logger: 'http', msg: 'server running' }),
      '',
    ]);
    expect(result).toEqual({ days: [], skipped: 0 });
  });

  it('REQ-403: reports lines that are not access records instead of counting them', () => {
    const result = tally([
      'not json',
      '{"broken"',
      JSON.stringify({ logger: 'http.log.access.log0', ts: 'soon', request: {} }),
      access(1e20, 'GET', '/', 200),
      access(Number.NaN, 'GET', '/', 200),
      access(LATE, 'GET', '/', 200),
    ]);
    expect(result.skipped).toBe(5);
    expect(render(result)).toMatch(/^day\s+views\s+nav-docs/);
    expect(render(result)).toMatch(/total\s+1\s/);
    expect(render(result)).toMatch(/5 line\(s\) weren't access records/);
  });
});

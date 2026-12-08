import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tally } from '../../analytics/tally.js';

// The real Caddy from the site image (REQ-403): what the analytics log keeps and what it skips.
const siteDir = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string): string => readFileSync(join(siteDir, path), 'utf8');
const CADDY_IMAGE = /ARG CADDY_IMAGE=(\S+)/.exec(read('Dockerfile'))?.[1] ?? 'missing';

async function caddy(analytics: 'on' | 'off'): Promise<StartedTestContainer> {
  return (
    new GenericContainer(CADDY_IMAGE)
      .withEnvironment({ RELAY_SITE_ANALYTICS: analytics })
      .withCopyContentToContainer([
        { content: read('Caddyfile'), target: '/etc/caddy/Caddyfile' },
        { content: read('analytics/on.caddy'), target: '/etc/caddy/analytics/on.caddy' },
        { content: read('analytics/off.caddy'), target: '/etc/caddy/analytics/off.caddy' },
        { content: '<!doctype html><title>t</title>', target: '/srv/index.html' },
        { content: 'body{}', target: '/srv/assets/site.css' },
      ])
      .withExposedPorts(8080)
      // A health probe on / would itself count as a page view.
      .withWaitStrategy(Wait.forLogMessage(/serving initial configuration/))
      .start()
  );
}

const base = (c: StartedTestContainer): string =>
  `http://${c.getHost()}:${String(c.getMappedPort(8080))}`;

// fetch() normalises the URL (`/./` and `..` go), so look-alike targets go out byte for byte here.
function raw(c: StartedTestContainer, method: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: c.getHost(), port: c.getMappedPort(8080), method, path }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve(res.statusCode ?? 0);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function logs(c: StartedTestContainer): Promise<string[]> {
  // Caddy writes the access log as it answers; give the last line a moment to arrive.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const stream = await c.logs();
  const lines: string[] = [];
  await new Promise<void>((resolve) => {
    stream.on('data', (chunk: Buffer | string) => lines.push(...String(chunk).split('\n')));
    setTimeout(() => {
      stream.destroy();
      resolve();
    }, 300);
  });
  return lines.filter((l) => l.includes('http.log.access'));
}

/**
 * The words an access log line spells: its keys, string values and whole numbers. Fractions are
 * left out, because a timing like 0.000049999 spells digits a leaked port would too, and no host,
 * port or userinfo is ever written as one.
 */
function wordsOf(lines: readonly string[]): string {
  const words: string[] = [];
  const stack: unknown[] = lines.map((l): unknown => JSON.parse(l));
  for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
    if (typeof at === 'string') words.push(at);
    else if (typeof at === 'number' && Number.isInteger(at)) words.push(String(at));
    else if (typeof at === 'object' && at !== null) {
      for (const [key, child] of Object.entries(at)) {
        words.push(key);
        stack.push(child);
      }
    }
  }
  return words.join('\n');
}

let onBox: StartedTestContainer | undefined;
let offBox: StartedTestContainer | undefined;

beforeAll(async () => {
  [onBox, offBox] = await Promise.all([caddy('on'), caddy('off')]);
}, 180_000);

afterAll(async () => {
  await Promise.all([onBox?.stop(), offBox?.stop()]);
});

const visit = async (c: StartedTestContainer): Promise<void> => {
  const url = base(c);
  const agent = { 'user-agent': 'Probe/1.0 secret-agent', referer: 'https://elsewhere.test/' };
  await fetch(`${url}/?utm_source=mail&uid=42`, { headers: agent });
  await fetch(`${url}/assets/site.css`, { headers: agent });
  const ping = await fetch(`${url}/hit/cta/hero-docs`, {
    method: 'POST',
    headers: { ...agent, 'ping-to': 'https://github.com/' },
    body: 'PING',
  });
  expect(ping.status).toBe(204);
  await fetch(`${url}/`, { headers: { ...agent, dnt: '1' } });
  await fetch(`${url}/`, { headers: { ...agent, 'sec-gpc': '1' } });
  await fetch(`${url}/hit/cta/nav-docs`, { method: 'POST', headers: { 'sec-gpc': '1' } });
};

describe('site analytics in Caddy (REQ-403)', () => {
  it('REQ-403: the leak check reads every word of a log line but not the digits of a timing', () => {
    const line = (extra: object): string =>
      JSON.stringify({ msg: 'handled request', duration: 0.000049999, status: 200, ...extra });
    const leaks = /secret|evil|tracking|aaaa|9999/;
    expect(wordsOf([line({ request: { method: 'GET', uri: '/' } })])).not.toMatch(leaks);
    expect(wordsOf([line({ request: { host: 'evil.example:9999' } })])).toMatch(leaks);
    expect(wordsOf([line({ request: { remote_port: 9999 } })])).toMatch(leaks);
    expect(wordsOf([line({ request: { headers: { Authorization: ['secret'] } } })])).toMatch(leaks);
  });

  it('REQ-403: on, logs one page view and one click, nothing for DNT, GPC or assets', async () => {
    if (onBox === undefined) throw new Error('not started');
    await visit(onBox);
    const lines = await logs(onBox);
    expect(lines).toHaveLength(2);
    const counted = tally(lines);
    expect(counted.skipped).toBe(0);
    expect(counted.days).toHaveLength(1);
    expect(counted.days[0]?.views).toBe(1);
    expect(counted.days[0]?.clicks['hero-docs']).toBe(1);
    expect(counted.days[0]?.clicks['nav-docs']).toBe(0);
  }, 30_000);

  it('REQ-403: on, the log keeps no address, agent, referrer, query string or cookie', async () => {
    if (onBox === undefined) throw new Error('not started');
    await visit(onBox);
    const lines = await logs(onBox);
    // Checked against real traffic: an empty log would pass every check below.
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const text = lines.join('\n');
    expect(text).not.toMatch(/remote_ip|client_ip|remote_port|headers|user_id/);
    expect(text).not.toMatch(/Probe|secret-agent|elsewhere|utm_source|uid=42/);
    // Whole dotted quads only: Caddy's epoch "ts" can read 1796733172.38, which a bare /172\./ caught.
    expect(text).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    const res = await fetch(`${base(onBox)}/`);
    expect(res.headers.get('set-cookie')).toBeNull();
  }, 30_000);

  it('REQ-403: on, a wrong method, an unknown name or a long path gets 404 and is not logged', async () => {
    if (onBox === undefined) throw new Error('not started');
    const url = base(onBox);
    const before = (await logs(onBox)).length;
    const stray = [
      ['GET', '/hit/cta/hero-docs'],
      ['PUT', '/hit/cta/hero-docs'],
      ['DELETE', '/hit/cta/hero-docs'],
      ['POST', '/hit/cta/made-up'],
      ['POST', '/hit/cta/hero-docs;uid=42'],
      ['POST', `/hit/cta/${'a'.repeat(16_000)}`],
      ['POST', '/hit/other'],
    ] as const;
    for (const [method, path] of stray) {
      const res = await fetch(`${url}${path}`, { method });
      expect(res.status, `${method} ${path.slice(0, 40)}`).toBe(404);
    }
    const after = await logs(onBox);
    expect(after).toHaveLength(before);
    expect(after.join('\n')).not.toMatch(/made-up|uid=42|aaaa|hit\/other/);
  }, 30_000);

  it('REQ-403: on, a look-alike spelling of a real name is refused and not logged', async () => {
    if (onBox === undefined) throw new Error('not started');
    const before = (await logs(onBox)).length;
    // Caddy's path matcher ignores case and cleans the path, but the log keeps the raw target.
    const lookAlikes = [
      '/HIT/CTA/NAV-DOCS',
      '/hit/cta/Nav-Docs',
      '/hit/cta/nav%2Ddocs',
      '/hit//cta/nav-docs',
      '/hit/cta/./nav-docs',
      '/hit/cta/x/../nav-docs',
      `/hit${'/'.repeat(20_000)}cta/nav-docs`,
      '/hit/cta/nav-docs?uid=42',
      '/hit/cta/nav-docs/',
    ];
    for (const path of lookAlikes) {
      expect(await raw(onBox, 'POST', path), path.slice(0, 40)).toBe(404);
    }
    // Page loads are matched as exactly: a padded path is served but never counted.
    expect(await raw(onBox, 'GET', '/'.repeat(20_000))).toBeLessThan(500);
    expect(await raw(onBox, 'GET', '/INDEX.HTML')).toBeLessThan(500);
    const after = await logs(onBox);
    expect(after).toHaveLength(before);
  }, 30_000);

  it('REQ-403: on, only a GET of the exact raw / or /index.html target counts as a page view', async () => {
    if (onBox === undefined) throw new Error('not started');
    const before = (await logs(onBox)).length;
    // Absolute-form targets carry a host and userinfo the log must never hold, however long.
    const pages = [
      ['GET', 'http://user:secret@evil.example/'],
      ['GET', 'http://uid-42-tracking-token/'],
      ['GET', 'http://evil.example:9999/index.html'],
      ['GET', `http://${'a'.repeat(20_000)}.example/`],
      ['GET', '/%69ndex.html'],
      ['GET', '/index%2Ehtml'],
      ['GET', '/%2F'],
      ['POST', '/'],
      ['DELETE', '/index.html'],
      ['HEAD', '/'],
    ] as const;
    for (const [method, path] of pages) {
      expect(await raw(onBox, method, path), `${method} ${path.slice(0, 40)}`).toBeGreaterThan(0);
    }
    const after = await logs(onBox);
    expect(after).toHaveLength(before);
    expect(wordsOf(after)).not.toMatch(/secret|evil|tracking|aaaa|9999/);
    // The words above can't hide in a number, so the raw lines must not hold them either.
    expect(after.join('\n')).not.toMatch(/secret|evil|tracking|aaaa/);
    // The real page still counts, with or without a query string.
    expect(await raw(onBox, 'GET', '/index.html?ref=x')).toBe(200);
    expect(await logs(onBox)).toHaveLength(before + 1);
  }, 30_000);

  it('REQ-403: off, nothing is logged and there is no hit endpoint', async () => {
    if (offBox === undefined) throw new Error('not started');
    await fetch(`${base(offBox)}/`);
    const ping = await fetch(`${base(offBox)}/hit/cta/hero-docs`, { method: 'POST' });
    expect(ping.status).not.toBe(204);
    expect(await logs(offBox)).toEqual([]);
  }, 30_000);
});

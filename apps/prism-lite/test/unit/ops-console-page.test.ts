// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleAssets } from '../../src/console-assets.js';

// A path, not a URL: under jsdom the global URL isn't the one node:fs accepts.
const here = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(here, '../../console/index.html'), 'utf8');
const body = /<body>([\s\S]*)<\/body>/.exec(page)?.[1] ?? '';

interface Call {
  readonly url: URL;
  readonly authorization: string | null;
}

let run = 0;

/** A fresh page and a fresh copy of the script, so each test starts signed out. */
async function open(answer: (url: URL) => Response | Promise<Response>): Promise<Call[]> {
  document.body.innerHTML = body;
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://gateway.test');
    calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    return Promise.resolve(answer(url));
  });
  run += 1;
  await import(/* @vite-ignore */ `../../console/app.js?run=${String(run)}`);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

const json = (status: number, value: unknown): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const sums = {
  requests: 12,
  errors: 2,
  fallbacks: 1,
  cache_hits: 3,
  cache_lookups: 8,
  cache_hit_rate: 0.375,
  prompt_tokens: '1000',
  completion_tokens: '500',
  cost_micros: '1234567',
  charged_micros: '1200000',
};

const usage = {
  from: '2026-12-04T00:00:00.000Z',
  to: '2026-12-05T00:00:00.000Z',
  group_by: 'key',
  groups: [
    { ...sums, group: 'key_demo', cost_micros: '1200000' },
    // A key id is gateway data, so markup in it must show as text.
    { ...sums, group: '<img src=x onerror=alert(1)>', requests: 1, cost_micros: '34567' },
    { ...sums, group: null, requests: 0, cache_hit_rate: null, cost_micros: '0' },
  ],
  totals: sums,
  truncated: false,
};

const request = {
  id: 'req_1',
  created_at: '2026-12-04T10:11:12.000Z',
  key_id: 'key_demo',
  route: 'fast',
  connection: null,
  model: 'mock-fast-1',
  status: 200,
  error_code: null,
  prompt_tokens: 10,
  completion_tokens: 5,
  cost_micros: '120000',
  fallback: true,
  cache_hit: false,
  latency_ms: 42,
  trace_id: null,
  otel_trace_id: null,
  run_id: null,
  step_seq: null,
  cache: 'miss',
  route_reason: null,
  attempts: 2,
  charged_micros: '120000',
  charge_status: 'settled',
  replayed: false,
};

const gateway = (url: URL): Response =>
  url.pathname === '/admin/usage'
    ? json(200, usage)
    : json(200, { requests: [request], next_cursor: null });

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof type)) throw new Error(`#${id} is not a ${type.name}`);
  return el;
}

function submit(token: string): void {
  byId('token', HTMLInputElement).value = token;
  byId('unlock', HTMLFormElement).dispatchEvent(
    new Event('submit', { bubbles: true, cancelable: true }),
  );
}

const rows = (id: string): string[][] =>
  [...byId(id, HTMLTableSectionElement).rows].map((tr) =>
    [...tr.cells].map((td) => td.textContent),
  );

async function settled(): Promise<void> {
  await vi.waitFor(() => {
    expect(byId('status', HTMLParagraphElement).textContent).not.toBe('Loading…');
  });
}

describe('REQ-531: ops console page', () => {
  it.each([1, 7, 30])(
    'REQ-531: shows totals, usage by key and recent requests for %i day(s)',
    async (days) => {
      const calls = await open(gateway);
      byId('window', HTMLSelectElement).value = String(days);
      submit('admin-secret');
      await settled();
      expect(byId('error', HTMLParagraphElement).textContent).toBe('');
      expect(byId('report', HTMLElement).hidden).toBe(false);
      const totals = [...byId('totals', HTMLElement).querySelectorAll('div')].map((d) => [
        d.querySelector('dt')?.textContent,
        d.querySelector('dd')?.textContent,
      ]);
      expect(totals).toEqual([
        ['Calls', '12'],
        ['Errors', '2'],
        ['Cache hit rate', '37.5%'],
        ['Fallbacks', '1'],
        ['Cost', '$1.234567'],
      ]);
      expect(rows('keys')).toEqual([
        ['key_demo', '12', '2', '37.5%', '1', '$1.20'],
        ['<img src=x onerror=alert(1)>', '1', '2', '37.5%', '1', '$0.034567'],
        ['(no key)', '0', '2', '—', '1', '$0.00'],
      ]);
      expect(document.querySelector('img')).toBeNull();
      expect(rows('recent')).toEqual([
        [
          '2026-12-04 10:11:12',
          'key_demo',
          'fast',
          'mock-fast-1',
          '200',
          'miss',
          'yes',
          '42 ms',
          '$0.12',
        ],
      ]);
      // Both reads cover the chosen window and carry the token as a bearer header.
      expect(calls.map((c) => c.url.pathname).sort()).toEqual(['/admin/requests', '/admin/usage']);
      for (const call of calls) {
        expect(call.authorization).toBe('Bearer admin-secret');
        const from = Date.parse(call.url.searchParams.get('from') ?? '');
        const to = Date.parse(call.url.searchParams.get('to') ?? '');
        expect(to - from).toBe(days * 86_400_000);
      }
      expect(
        calls.find((c) => c.url.pathname === '/admin/usage')?.url.searchParams.get('group_by'),
      ).toBe('key');
      expect(
        calls.find((c) => c.url.pathname === '/admin/requests')?.url.searchParams.get('limit'),
      ).toBe('50');
    },
  );

  it('REQ-531: keeps the token in memory only and reloads without asking again', async () => {
    const calls = await open(gateway);
    submit('admin-secret');
    await settled();
    expect(byId('token', HTMLInputElement).value).toBe('');
    expect(window.sessionStorage.length + window.localStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    submit('');
    await vi.waitFor(() => {
      expect(calls).toHaveLength(4);
    });
    expect(calls[3]?.authorization).toBe('Bearer admin-secret');
  });

  it('REQ-531: a refused token says so, hides the report and asks again', async () => {
    let refuse = false;
    const calls = await open((url) =>
      refuse ? json(401, { error: { code: 'unauthorized', message: 'no' } }) : gateway(url),
    );
    submit('admin-secret');
    await settled();
    refuse = true;
    submit('');
    await vi.waitFor(() => {
      expect(byId('error', HTMLParagraphElement).textContent).toBe(
        'The gateway refused that admin token.',
      );
    });
    expect(byId('report', HTMLElement).hidden).toBe(true);
    expect(document.activeElement).toBe(byId('token', HTMLInputElement));
    // The refused token is dropped, so an empty submit asks for one instead of retrying it.
    const sent = calls.length;
    submit('');
    expect(byId('error', HTMLParagraphElement).textContent).toBe('Enter the admin token.');
    expect(calls).toHaveLength(sent);
  });

  it('REQ-531: any other gateway error shows its message', async () => {
    await open((url) =>
      url.pathname === '/admin/usage'
        ? json(400, {
            error: { code: 'invalid_request', message: 'the window is at most 92 days' },
          })
        : gateway(url),
    );
    submit('admin-secret');
    await settled();
    expect(byId('error', HTMLParagraphElement).textContent).toBe('the window is at most 92 days');
  });

  it('REQ-570: a call answered from the replay store shows replay where the cache outcome goes', async () => {
    await open((url) =>
      url.pathname === '/admin/usage'
        ? json(200, usage)
        : json(200, {
            requests: [{ ...request, cache: 'bypass', replayed: true, cost_micros: '0' }],
            next_cursor: null,
          }),
    );
    submit('admin-secret');
    await settled();
    expect(rows('recent')[0]?.[5]).toBe('replay');
  });

  it('REQ-531: an empty window says there were no requests', async () => {
    await open((url) =>
      url.pathname === '/admin/usage'
        ? json(200, { ...usage, groups: [], truncated: false })
        : json(200, { requests: [], next_cursor: null }),
    );
    submit('admin-secret');
    await settled();
    expect(rows('recent')).toEqual([['No requests in this window.']]);
    expect(byId('keys-truncated', HTMLParagraphElement).hidden).toBe(true);
  });
  it('REQ-531: the CSP hash matches the style as the browser parses it, CRLF line ends included', () => {
    const parsed = new DOMParser().parseFromString(page, 'text/html');
    const style = parsed.querySelector('style')?.textContent ?? '';
    const hash = `'sha256-${createHash('sha256').update(style).digest('base64')}'`;
    expect(consoleAssets(page, '').csp).toContain(`style-src ${hash}`);
    expect(consoleAssets(page.replace(/\n/g, '\r\n'), '').csp).toContain(`style-src ${hash}`);
  });

  it('REQ-531: a gateway error that is not JSON shows its status', async () => {
    await open((url) =>
      url.pathname === '/admin/usage'
        ? new Response('<html>Bad gateway</html>', { status: 502 })
        : gateway(url),
    );
    submit('admin-secret');
    await settled();
    expect(byId('error', HTMLParagraphElement).textContent).toBe('The gateway answered 502.');
  });

  it('REQ-531: a refused token wins over another error, so it is never kept', async () => {
    const calls = await open((url) =>
      url.pathname === '/admin/usage'
        ? json(400, { error: { code: 'invalid_request', message: 'bad window' } })
        : json(401, { error: { code: 'unauthorized', message: 'no' } }),
    );
    submit('admin-secret');
    await settled();
    expect(byId('error', HTMLParagraphElement).textContent).toBe(
      'The gateway refused that admin token.',
    );
    const sent = calls.length;
    submit('');
    expect(calls).toHaveLength(sent);
  });

  it('REQ-531: a slower earlier load never overwrites a newer one', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    await open(async (url) => {
      if (first && url.pathname === '/admin/requests') {
        first = false;
        await held;
        return json(200, { requests: [{ ...request, key_id: 'stale' }], next_cursor: null });
      }
      return gateway(url);
    });
    byId('window', HTMLSelectElement).value = '30';
    submit('admin-secret');
    byId('window', HTMLSelectElement).value = '1';
    submit('');
    await settled();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rows('recent').map((r) => r[1])).toEqual(['key_demo']);
    expect(byId('status', HTMLParagraphElement).textContent).toMatch(/^Showing /);
  });
});

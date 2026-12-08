import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadVerifyConfig } from '../../src/config.js';
import { percentile, renderVerification, verdictOf, type Check } from '../../src/domain/verify.js';
import { runVerify, type Fetch, type VerifyDeps } from '../../src/verify-cli.js';

const APP = fileURLToPath(new URL('../../', import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/embedder/${name}`, import.meta.url));
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const CONFIG = {
  gatewayUrl: 'http://gw.test',
  directUrl: 'http://alpha.test/v1',
  demoKey: 'pk_demo_' + 'd'.repeat(32),
  adminToken: 'a'.repeat(40),
};

interface Gateway {
  /** Usage totals the fake admin API reports per key id; by default what was charged. */
  usage?: (logged: Map<string, { requests: number; cost: bigint }>) => unknown;
  /** Overrides for one call: return a Response to answer it differently. */
  answer?: (key: string, body: Record<string, unknown>) => Response | undefined;
  healthDown?: boolean;
  /** Sees each /admin/usage query. */
  onUsage?: (query: URLSearchParams) => void;
}

const KEY_IDS: Record<string, string> = {
  [CONFIG.demoKey]: 'demo',
  'prism-team-alpha': 'team-alpha',
  'prism-team-throttled': 'team-throttled',
  'prism-team-broke': 'team-broke',
};

/** A gateway that answers as Prism does, logging each call it takes under its key id. */
function fakeGateway(g: Gateway = {}) {
  const logged = new Map<string, { requests: number; cost: bigint }>();
  let throttledLeft = 2;
  const log = (keyId: string, cost: bigint) => {
    const row = logged.get(keyId) ?? { requests: 0, cost: 0n };
    row.requests += 1;
    row.cost += cost;
    logged.set(keyId, row);
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const fetch: Fetch = (url, init) => {
    const headers = new Headers(init.headers);
    const key = (headers.get('authorization') ?? '').replace('Bearer ', '');
    if (url === `${CONFIG.gatewayUrl}/health`) {
      return Promise.resolve(g.healthDown === true ? json(503, {}) : json(200, { ok: true }));
    }
    if (url.startsWith(`${CONFIG.gatewayUrl}/admin/usage?`)) {
      if (key !== CONFIG.adminToken) return Promise.resolve(json(401, {}));
      g.onUsage?.(new URL(url).searchParams);
      const groups =
        g.usage?.(logged) ??
        [...logged].map(([group, row]) => ({
          group,
          requests: row.requests,
          cost_micros: String(row.cost),
          charged_micros: String(row.cost),
        }));
      return Promise.resolve(json(200, { groups }));
    }
    const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
    const req = typeof body === 'object' && body !== null ? { ...body } : {};
    if (url === `${CONFIG.directUrl}/chat/completions`) {
      return Promise.resolve(json(200, { choices: [{ message: { content: 'ok' } }] }));
    }
    const override = g.answer?.(key, req);
    const keyId = KEY_IDS[key];
    if (keyId === undefined) return Promise.resolve(json(401, { error: { code: 'unauthorized' } }));
    if (override !== undefined) {
      log(keyId, 0n);
      return Promise.resolve(override);
    }
    if (keyId === 'team-throttled') {
      if (throttledLeft === 0) {
        log(keyId, 0n);
        return Promise.resolve(json(429, {}));
      }
      throttledLeft -= 1;
    }
    if (keyId === 'team-broke') {
      log(keyId, 0n);
      return Promise.resolve(json(402, {}));
    }
    if ('stream' in req && req.stream === true) {
      log(keyId, 11n);
      return Promise.resolve(
        new Response(
          'data: {"choices":[]}\n\nevent: prism.usage\ndata: {"cost_usd":"0.000011"}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    }
    log(keyId, 13n);
    return Promise.resolve(
      json(200, { choices: [] }, { 'x-prism-provider': 'alpha', 'x-prism-cost-usd': '0.000013' }),
    );
  };
  return { fetch, logged };
}

function deps(fetch: Fetch) {
  const written: { path: string; text: string }[] = [];
  let t = 0;
  const d: VerifyDeps = {
    fetch,
    now: () => (t += 5),
    clock: () => new Date('2026-12-08T10:00:00Z'),
    git: () => ({ commit: 'c0ffee', dirty: false }),
    write: (path, text) => written.push({ path, text }),
  };
  return { d, written };
}

describe('REQ-532: prism verification', () => {
  it('REQ-532: a healthy gateway passes smoke, admission, load and accounting; the cache eval waits on the model', async () => {
    const { fetch } = fakeGateway();
    const { d, written } = deps(fetch);
    const result = await runVerify(['--calls', '20', '--concurrency', '4'], APP, CONFIG, d);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('verdict: incomplete');
    expect(result.stdout).toMatch(/^pending +cache/m);
    expect(result.stdout).not.toMatch(/^fail/m);
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toMatch(/docs\/showcases\/prism-verification\.md$/);
    const page = written[0]?.text ?? '';
    expect(page.split('\n')[0]).toBe('<!-- doc: vetted 2026-12-08 -->');
    expect(page).toContain('commit `c0ffee`');
    expect(page).toContain('Verdict: **incomplete**');
    expect(page).toContain(
      '| rate limit (2 per minute, 8 at once) | pass | 2 admitted, 6 refused 429, over-admission 0 |',
    );
    expect(page).toContain('| key demo: requests logged | pass | 21 sent, 21 logged |');
    expect(page).toContain('| key team-alpha: cost charged to callers | pass |');
    expect(page).toMatch(/\| Gateway \| 20\/20 \|/);
    expect(page).toMatch(
      /\| pnpm prism:eval:routing \| pass \| auto, then length baseline: \d+\/56/,
    );
    expect(page).toContain('| pnpm prism:eval:cache | pending |');
    // Refusals are reconciled too: logged at no cost.
    expect(page).toContain('| key team-throttled: requests logged | pass | 8 sent, 8 logged |');
    expect(page).toContain('| key team-broke: requests logged | pass | 5 sent, 5 logged |');
  });

  it('REQ-532: neither the demo key nor the admin token is ever printed or written', async () => {
    const { fetch } = fakeGateway({
      answer: (key) => (key === CONFIG.demoKey ? new Response('{}', { status: 500 }) : undefined),
    });
    const { d, written } = deps(fetch);
    const result = await runVerify(['--calls', '2'], APP, CONFIG, d);
    for (const text of [result.stdout, result.stderr, written[0]?.text ?? '']) {
      expect(text).not.toContain(CONFIG.demoKey);
      expect(text).not.toContain(CONFIG.adminToken);
    }
  });

  it('REQ-532: the usage window is padded on both sides for clock skew between the run and the database', async () => {
    const seen: URLSearchParams[] = [];
    const { d } = deps(fakeGateway({ onUsage: (q) => seen.push(q) }).fetch);
    await runVerify(['--calls', '1'], APP, CONFIG, d);
    expect(seen.map((q) => [q.get('from'), q.get('to'), q.get('group_by')])).toEqual([
      ['2026-12-08T09:59:30.000Z', '2026-12-08T10:00:30.000Z', 'key'],
    ]);
  });

  it.each<[string, NonNullable<Gateway['answer']>, RegExp]>([
    [
      'a stream with no [DONE]',
      (key, body) =>
        key === 'prism-team-alpha' && body['stream'] === true
          ? new Response('event: prism.usage\ndata: {"cost_usd":"0.000001"}\n\n', {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            })
          : undefined,
      /\| streamed completion \| fail \| HTTP 200, usage event, no \[DONE\] \|/,
    ],
    [
      'an answer without a provider',
      (key, body) =>
        key === CONFIG.demoKey && JSON.stringify(body).includes('verification run')
          ? new Response('{}', { status: 200, headers: { 'x-prism-cost-usd': '0.000001' } })
          : undefined,
      /\| chat completion \| fail \| HTTP 200, provider none/,
    ],
    [
      'a load call that fails',
      (key, body) =>
        key === CONFIG.demoKey && JSON.stringify(body).includes('Load call 1:')
          ? new Response('{}', { status: 503 })
          : undefined,
      /\| gateway calls \| fail \| 1\/2 answered 200 \|/,
    ],
    [
      'a throttled key refused with something other than 429',
      (key) => (key === 'prism-team-throttled' ? new Response('{}', { status: 500 }) : undefined),
      /\| rate limit \(2 per minute, 8 at once\) \| fail \| 0 admitted, 0 refused 429/,
    ],
  ])('REQ-532: %s fails the run', async (_name, answer, line) => {
    const { d, written } = deps(fakeGateway({ answer }).fetch);
    expect((await runVerify(['--calls', '2'], APP, CONFIG, d)).code).toBe(1);
    expect(written[0]?.text).toMatch(line);
  });

  it('REQ-532: an unknown key that is let in fails the smoke check', async () => {
    const base = fakeGateway().fetch;
    const fetch: Fetch = (url, init) =>
      new Headers(init.headers).get('authorization')?.includes('not-a-real-key') === true
        ? Promise.resolve(new Response('{}', { status: 200 }))
        : base(url, init);
    const { d, written } = deps(fetch);
    expect((await runVerify(['--calls', '1'], APP, CONFIG, d)).code).toBe(1);
    expect(written[0]?.text).toContain('| unknown key | fail | HTTP 200 |');
  });

  it('REQ-532: outside a git checkout the commit is marked unknown; an unwritable report exits 2', async () => {
    const { fetch } = fakeGateway();
    const { d, written } = deps(fetch);
    const noGit: VerifyDeps = {
      ...d,
      git: () => {
        throw new Error('not a git repository');
      },
    };
    await runVerify(['--calls', '1'], APP, CONFIG, noGit);
    expect(written[0]?.text).toContain('commit `unknown (not a git checkout)`');
    const unwritable: VerifyDeps = {
      ...d,
      write: () => {
        throw new Error('ENOENT: no such file or directory');
      },
    };
    const result = await runVerify(
      ['--calls', '1', '--out', '/nope/x.md'],
      APP,
      CONFIG,
      unwritable,
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('could not write /nope/x.md: ENOENT');
  });

  it('REQ-532: a key admitted past its rate limit counts as over-admission and fails the run', async () => {
    const { fetch } = fakeGateway({
      answer: (key) =>
        key === 'prism-team-throttled'
          ? new Response('{}', { status: 200, headers: { 'x-prism-cost-usd': '0.000000' } })
          : undefined,
    });
    const { d, written } = deps(fetch);
    const result = await runVerify(['--calls', '2'], APP, CONFIG, d);
    expect(result.code).toBe(1);
    expect(written[0]?.text).toContain('| fail | 8 admitted, 0 refused 429, over-admission 6 |');
  });

  it('REQ-532: logged totals that differ from what callers were charged fail the reconciliation', async () => {
    const { fetch } = fakeGateway({
      usage: (logged) =>
        [...logged].map(([group, row]) => ({
          group,
          requests: row.requests + (group === 'demo' ? 1 : 0),
          cost_micros: String(row.cost),
          charged_micros: String(group === 'demo' ? row.cost - 1n : row.cost),
        })),
    });
    const { d, written } = deps(fetch);
    const result = await runVerify(['--calls', '3'], APP, CONFIG, d);
    expect(result.code).toBe(1);
    const page = written[0]?.text ?? '';
    expect(page).toContain('| key demo: requests logged | fail | 4 sent, 5 logged |');
    expect(page).toMatch(/\| key demo: cost settled against budgets \| fail \|/);
    expect(page).toMatch(/\| key team-alpha: requests logged \| pass \|/);
  });

  it('REQ-532: a call that answers without a charge fails the reconciliation', async () => {
    const { fetch } = fakeGateway({
      answer: (key, body) =>
        key === CONFIG.demoKey && JSON.stringify(body).includes('Load call 0:')
          ? new Response('{}', { status: 200 })
          : undefined,
    });
    const { d, written } = deps(fetch);
    expect((await runVerify(['--calls', '2'], APP, CONFIG, d)).code).toBe(1);
    expect(written[0]?.text).toContain('(1 calls without one)');
  });

  it('REQ-532: an unreachable gateway fails at the health check and still writes the report', async () => {
    const { fetch } = fakeGateway({ healthDown: true });
    const { d, written } = deps(fetch);
    const result = await runVerify([], APP, CONFIG, d);
    expect(result.code).toBe(1);
    expect(written[0]?.text).toContain('| GET /health | fail | HTTP 503 |');
    const refused = deps(() => Promise.reject(new Error('connect ECONNREFUSED')));
    expect((await runVerify([], APP, CONFIG, refused.d)).code).toBe(1);
    expect(refused.written[0]?.text).toContain('ECONNREFUSED');
  });

  it('REQ-532: with the model given, the cache eval runs and its report is on the page', async () => {
    const { fetch } = fakeGateway();
    const { d, written } = deps(fetch);
    const result = await runVerify(
      [
        '--calls',
        '2',
        '--model',
        fixture('tiny-bert.onnx'),
        '--model-sha256',
        sha(fixture('tiny-bert.onnx')),
        '--vocab',
        fixture('vocab.txt'),
        '--vocab-sha256',
        sha(fixture('vocab.txt')),
      ],
      APP,
      CONFIG,
      d,
    );
    expect(result.code).toBe(0);
    const page = written[0]?.text ?? '';
    expect(page).toContain('Verdict: **passed**');
    expect(page).toMatch(/\| pnpm prism:eval:cache \| pass \| threshold \d\.\d\d/);
    expect(page).toContain('embedding model: tiny-bert@');
  });

  it.each([
    [['--calls', '0'], '--calls must be'],
    [['--concurrency', '101'], '--concurrency must be'],
    [['--nope'], 'Unknown option'],
  ])('REQ-532: %j is a usage error, exit 2, with no report', async (argv, message) => {
    const { d, written } = deps(fakeGateway().fetch);
    const result = await runVerify(argv, APP, CONFIG, d);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(written).toEqual([]);
  });

  it('REQ-532: the demo key and admin token come from the env and are required', () => {
    expect(
      loadVerifyConfig({ PRISM_DEMO_KEY: CONFIG.demoKey, PRISM_ADMIN_TOKEN: CONFIG.adminToken }),
    ).toEqual({
      gatewayUrl: 'http://127.0.0.1:8091',
      directUrl: 'http://127.0.0.1:9101/v1',
      demoKey: CONFIG.demoKey,
      adminToken: CONFIG.adminToken,
    });
    expect(() => loadVerifyConfig({ PRISM_DEMO_KEY: CONFIG.demoKey })).toThrow(ConfigError);
  });

  it('REQ-532: percentiles are nearest-rank, and any failure outranks a pending check', () => {
    expect(percentile([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([], 95)).toBe(0);
    const c = (status: Check['status']): Check => ({
      section: 'smoke',
      name: 'n',
      status,
      detail: 'a | b\nc',
    });
    expect(verdictOf([c('pass'), c('pending'), c('fail')])).toBe('failed');
    expect(verdictOf([c('pass'), c('pending')])).toBe('incomplete');
    expect(verdictOf([c('pass')])).toBe('passed');
    const page = renderVerification({
      commit: 'abc',
      dirty: true,
      startedAt: 'now',
      gatewayUrl: 'u',
      checks: [c('pass')],
    });
    expect(page).toContain('with uncommitted changes');
    expect(page).toContain('| n | pass | a \\| b c |');
  });
});

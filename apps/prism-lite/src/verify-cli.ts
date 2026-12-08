import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { runCacheEval } from './cache-eval-cli.js';
import type { VerifyConfig } from './config.js';
import { ROUTER_WEIGHTS } from './domain/router/weights.js';
import {
  renderVerification,
  summarize,
  verdictOf,
  type Check,
  type VerifyRun,
} from './domain/verify.js';
import { runRoutingEval, type CliResult } from './routing-eval-cli.js';

/** The seeded pack keys (data/seed_keys.json) whose limits the admission checks lean on. */
const THROTTLED_KEY = 'prism-team-throttled';
const THROTTLED_RPM = 2;
const BROKE_KEY = 'prism-team-broke';
const DEMO_KEY_ID = 'demo';
/** A pack key that may stream (showcase policy, REQ-521); the demo key may not. */
const STREAM_KEY = 'prism-team-alpha';
const STREAM_KEY_ID = 'team-alpha';
const CALL_TIMEOUT_MS = 30_000;
const WINDOW_PAD_MS = 30_000;
const REPORT = 'docs/showcases/prism-verification.md';
const USAGE = [
  'usage: pnpm prism:verify [--calls <n>] [--concurrency <n>] [--out <file>]',
  '         [--model <onnx>] [--model-sha256 <hex>] [--vocab <txt>] [--vocab-sha256 <hex>]',
  'needs PRISM_DEMO_KEY and PRISM_ADMIN_TOKEN as the stack was started with',
].join('\n');

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface VerifyDeps {
  readonly fetch: Fetch;
  readonly now: () => number;
  readonly clock: () => Date;
  readonly git: () => { readonly commit: string; readonly dirty: boolean };
  readonly write: (path: string, text: string) => void;
}

interface Outcome {
  readonly status: number;
  readonly ms: number;
  /** Micro-dollars the gateway says it charged: the header, or a stream's usage event. */
  readonly costMicros: bigint | undefined;
  readonly text: string;
  readonly headers: Headers;
}

const micros = (usd: string | null | undefined): bigint | undefined =>
  usd !== null && usd !== undefined && /^\d+\.\d{6}$/.test(usd)
    ? BigInt(usd.replace('.', ''))
    : undefined;

/** The `prism.usage` event's cost, the final one for a stream (REQ-523). */
function streamCost(text: string): bigint | undefined {
  const at = text.indexOf('event: prism.usage\ndata: ');
  if (at < 0) return undefined;
  const line = text.slice(at + 'event: prism.usage\ndata: '.length).split('\n')[0] ?? '';
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null && 'cost_usd' in parsed
      ? micros(typeof parsed.cost_usd === 'string' ? parsed.cost_usd : undefined)
      : undefined;
  } catch {
    return undefined;
  }
}

async function pool<T>(count: number, concurrency: number, task: (i: number) => Promise<T>) {
  const out: T[] = [];
  let next = 0;
  const lane = async () => {
    while (next < count) {
      const i = next;
      next += 1;
      out[i] = await task(i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, lane));
  return out;
}

/**
 * `pnpm prism:verify` (REQ-532): smoke, admission under concurrency, a timed load against the
 * gateway and the mock provider directly, reconciliation of what callers were charged against
 * the gateway's own usage totals, and both evals. Writes the report page, then exits 0 when
 * nothing failed (a cache eval waiting on the model is pending, not failed), 1 when something
 * did, 2 on a usage error.
 */
export async function runVerify(
  argv: readonly string[],
  appDir: string,
  config: VerifyConfig,
  deps: VerifyDeps,
): Promise<CliResult> {
  let values: {
    calls?: string;
    concurrency?: string;
    out?: string;
    model?: string;
    'model-sha256'?: string;
    vocab?: string;
    'vocab-sha256'?: string;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        calls: { type: 'string' },
        concurrency: { type: 'string' },
        out: { type: 'string' },
        model: { type: 'string' },
        'model-sha256': { type: 'string' },
        vocab: { type: 'string' },
        'vocab-sha256': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return {
      code: 2,
      stdout: '',
      stderr: `${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`,
    };
  }
  const calls = Number(values.calls ?? '100');
  const concurrency = Number(values.concurrency ?? '10');
  if (!Number.isSafeInteger(calls) || calls < 1 || calls > 10_000) {
    return { code: 2, stdout: '', stderr: `--calls must be 1 to 10000\n${USAGE}\n` };
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 100) {
    return { code: 2, stdout: '', stderr: `--concurrency must be 1 to 100\n${USAGE}\n` };
  }

  const checks: Check[] = [];
  const check = (section: Check['section'], name: string, ok: boolean, detail: string) =>
    checks.push({ section, name, status: ok ? 'pass' : 'fail', detail });
  const startedAt = deps.clock();
  // Every tracked key's calls and charges, to set against the gateway's own totals.
  const ledger = new Map<string, { calls: number; charged: bigint; unknown: number }>();

  const call = async (
    url: string,
    key: string,
    body: Readonly<Record<string, unknown>>,
  ): Promise<Outcome> => {
    const t0 = deps.now();
    try {
      const res = await deps.fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const text = await res.text();
      const stream = res.headers.get('content-type')?.startsWith('text/event-stream') === true;
      return {
        status: res.status,
        ms: deps.now() - t0,
        costMicros: stream ? streamCost(text) : micros(res.headers.get('x-prism-cost-usd')),
        text,
        headers: res.headers,
      };
    } catch (err) {
      return {
        status: 0,
        ms: deps.now() - t0,
        costMicros: undefined,
        text: err instanceof Error ? err.message : String(err),
        headers: new Headers(),
      };
    }
  };
  const gateway = (key: string, body: Readonly<Record<string, unknown>>) =>
    call(`${config.gatewayUrl}/v1/chat/completions`, key, body);
  const tracked = async (key: string, keyId: string, body: Readonly<Record<string, unknown>>) => {
    const out = await gateway(key, body);
    // A refused call is still a logged request; only a call that never reached the gateway isn't.
    if (out.status !== 0) {
      const entry = ledger.get(keyId) ?? { calls: 0, charged: 0n, unknown: 0 };
      entry.calls += 1;
      // A refusal is logged at no cost; only an answer without its charge is a gap.
      if (out.costMicros !== undefined) entry.charged += out.costMicros;
      else if (out.status === 200) entry.unknown += 1;
      ledger.set(keyId, entry);
    }
    return out;
  };
  const demo = (body: Readonly<Record<string, unknown>>) =>
    tracked(config.demoKey, DEMO_KEY_ID, body);
  const ask = (content: string, extra: Readonly<Record<string, unknown>> = {}) => ({
    model: 'fast',
    messages: [{ role: 'user', content }],
    max_tokens: 32,
    temperature: 0,
    ...extra,
  });

  // Smoke.
  try {
    const health = await deps.fetch(`${config.gatewayUrl}/health`, {
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    check('smoke', 'GET /health', health.ok, `HTTP ${String(health.status)}`);
  } catch (err) {
    check('smoke', 'GET /health', false, err instanceof Error ? err.message : String(err));
    return finish();
  }
  const plain = await demo(ask('Say hello to the verification run.'));
  check(
    'smoke',
    'chat completion',
    plain.status === 200 &&
      plain.headers.get('x-prism-provider') !== null &&
      plain.costMicros !== undefined,
    `HTTP ${String(plain.status)}, provider ${plain.headers.get('x-prism-provider') ?? 'none'}, cost ${plain.headers.get('x-prism-cost-usd') ?? 'none'} USD`,
  );
  const streamed = await tracked(
    STREAM_KEY,
    STREAM_KEY_ID,
    ask('Stream a short greeting.', { stream: true }),
  );
  check(
    'smoke',
    'streamed completion',
    streamed.status === 200 &&
      streamed.costMicros !== undefined &&
      streamed.text.trimEnd().endsWith('data: [DONE]'),
    `HTTP ${String(streamed.status)}, ${streamed.costMicros === undefined ? 'no usage event' : 'usage event'}, ${streamed.text.includes('data: [DONE]') ? 'ends with [DONE]' : 'no [DONE]'}`,
  );
  const unknown = await gateway('prism-not-a-real-key-0000000000000000', ask('hello'));
  check('smoke', 'unknown key', unknown.status === 401, `HTTP ${String(unknown.status)}`);

  // Admission: never more calls in than a key's limits allow, however many arrive at once.
  const burst = THROTTLED_RPM * 4;
  const throttled = await Promise.all(
    Array.from({ length: burst }, () =>
      tracked(THROTTLED_KEY, 'team-throttled', ask('Count to three.')),
    ),
  );
  const admitted = throttled.filter((o) => o.status === 200).length;
  const limited = throttled.filter((o) => o.status === 429).length;
  check(
    'admission',
    `rate limit (${String(THROTTLED_RPM)} per minute, ${String(burst)} at once)`,
    admitted <= THROTTLED_RPM && admitted + limited === burst,
    `${String(admitted)} admitted, ${String(limited)} refused 429, over-admission ${String(Math.max(0, admitted - THROTTLED_RPM))}`,
  );
  const broke = await Promise.all(
    Array.from({ length: 5 }, () => tracked(BROKE_KEY, 'team-broke', ask('Count to three.'))),
  );
  const spent = broke.filter((o) => o.status === 200).length;
  check(
    'admission',
    'budget (0 USD, 5 at once)',
    spent === 0 && broke.every((o) => o.status === 402),
    `${String(spent)} admitted, ${String(broke.filter((o) => o.status === 402).length)} refused 402, over-admission ${String(spent)}`,
  );

  // Load: the same body through the gateway and straight to the provider behind `fast`.
  const viaGateway = await pool(calls, concurrency, (i) =>
    demo(ask(`Load call ${String(i)}: say ok.`)),
  );
  // A few untimed direct calls first, so neither path is timed cold.
  await pool(concurrency, concurrency, (i) =>
    call(`${config.directUrl}/chat/completions`, 'mock-key', {
      ...ask(`Warm-up ${String(i)}: say ok.`),
      model: 'alpha-small',
    }),
  );
  const direct = await pool(calls, concurrency, (i) =>
    call(`${config.directUrl}/chat/completions`, 'mock-key', {
      ...ask(`Load call ${String(i)}: say ok.`),
      model: 'alpha-small',
    }),
  );
  const okOf = (os: readonly Outcome[]) => os.filter((o) => o.status === 200);
  const gw = summarize(
    viaGateway.map((o) => o.ms),
    okOf(viaGateway).length,
  );
  const dr = summarize(
    direct.map((o) => o.ms),
    okOf(direct).length,
  );
  check('load', 'gateway calls', gw.ok === calls, `${String(gw.ok)}/${String(calls)} answered 200`);
  check('load', 'direct calls', dr.ok === calls, `${String(dr.ok)}/${String(calls)} answered 200`);
  const latency = { gateway: gw, direct: dr, concurrency };

  // Accounting: the gateway's own totals per key against what each caller was charged.
  // Rows carry the database's clock, not ours: pad both ends so a small skew drops none. The
  // RUNBOOK asks for a quiet stack, so the padding takes in no one else's calls.
  const from = new Date(startedAt.getTime() - WINDOW_PAD_MS);
  const to = new Date(deps.clock().getTime() + WINDOW_PAD_MS);
  try {
    const q = new URLSearchParams({
      from: from.toISOString(),
      to: to.toISOString(),
      group_by: 'key',
    });
    const res = await deps.fetch(`${config.gatewayUrl}/admin/usage?${q.toString()}`, {
      headers: { authorization: `Bearer ${config.adminToken}` },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const body: unknown = res.ok ? await res.json() : undefined;
    for (const [keyId, sent] of ledger) {
      const group = usageGroup(body, keyId);
      if (group === undefined) {
        check(
          'accounting',
          `key ${keyId}: usage totals`,
          false,
          `GET /admin/usage: HTTP ${String(res.status)}, no row for the key`,
        );
        continue;
      }
      check(
        'accounting',
        `key ${keyId}: requests logged`,
        group.requests === sent.calls,
        `${String(sent.calls)} sent, ${String(group.requests)} logged`,
      );
      check(
        'accounting',
        `key ${keyId}: cost charged to callers`,
        sent.unknown === 0 && group.cost === sent.charged,
        `${formatMicros(sent.charged)} USD from response headers and usage events${sent.unknown > 0 ? ` (${String(sent.unknown)} calls without one)` : ''}, ${formatMicros(group.cost)} USD logged`,
      );
      check(
        'accounting',
        `key ${keyId}: cost settled against budgets`,
        group.charged === group.cost,
        `${formatMicros(group.charged)} USD settled, ${formatMicros(group.cost)} USD logged`,
      );
    }
  } catch (err) {
    check('accounting', 'usage totals', false, err instanceof Error ? err.message : String(err));
  }

  // The evals run offline, on the sets their own REQs pinned.
  const routing = runRoutingEval([], appDir, ROUTER_WEIGHTS);
  const overall =
    routing.stdout.split('\n').find((l) => l.startsWith('overall')) ?? routing.stderr.trim();
  check(
    'routing',
    'pnpm prism:eval:routing',
    routing.code === 0,
    // The overall line's two scores are auto's, then the length baseline's.
    routing.code === 0
      ? `auto, then length baseline: ${overall.replace(/^overall\s+/, '').replace(/\s+/g, ' ')}`
      : overall,
  );
  let cacheReport: string | undefined;
  if (values['vocab-sha256'] === undefined) {
    checks.push({
      section: 'cache',
      name: 'pnpm prism:eval:cache',
      status: 'pending',
      detail: 'not run: needs the pinned MiniLM model and its vocab hash (REQ-525)',
    });
  } else {
    const flags = (['model', 'model-sha256', 'vocab', 'vocab-sha256'] as const).flatMap((f) => {
      const v = values[f];
      return v === undefined ? [] : [`--${f}`, v];
    });
    const cache = await runCacheEval(flags, appDir);
    cacheReport = cache.code === 0 ? cache.stdout : undefined;
    const pick =
      cache.stdout.split('\n').find((l) => l.startsWith('threshold ')) ?? cache.stderr.trim();
    const held = cache.stdout.split('\n').find((l) => l.startsWith('held-out ')) ?? '';
    check(
      'cache',
      'pnpm prism:eval:cache',
      cache.code === 0,
      `${pick} ${held}`.replace(/\s+/g, ' ').trim(),
    );
  }

  return finish(latency, routing.code === 0 ? routing.stdout : undefined, cacheReport);

  function finish(lat?: VerifyRun['latency'], routingReport?: string, cache?: string): CliResult {
    let source: { readonly commit: string; readonly dirty: boolean };
    try {
      source = deps.git();
    } catch {
      source = { commit: 'unknown (not a git checkout)', dirty: true };
    }
    const run: VerifyRun = {
      ...source,
      startedAt: startedAt.toISOString(),
      gatewayUrl: config.gatewayUrl,
      checks,
      ...(lat === undefined ? {} : { latency: lat }),
      ...(routingReport === undefined ? {} : { routingReport }),
      ...(cache === undefined ? {} : { cacheReport: cache }),
    };
    const page = renderVerification(run);
    const out = values.out ?? resolve(appDir, '../..', REPORT);
    try {
      deps.write(out, page);
    } catch (err) {
      return {
        code: 2,
        stdout: '',
        stderr: `could not write ${out}: ${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
    const verdict = verdictOf(checks);
    const summary = checks.map((c) => `${c.status.padEnd(7)} ${c.section}: ${c.name}: ${c.detail}`);
    return {
      code: verdict === 'failed' ? 1 : 0,
      stdout: `${summary.join('\n')}\nverdict: ${verdict}; report written to ${out}\n`,
      stderr: '',
    };
  }
}

function formatMicros(m: bigint): string {
  const s = m.toString().padStart(7, '0');
  return `${s.slice(0, -6)}.${s.slice(-6)}`;
}

const UsageBody = z.object({
  groups: z.array(
    z.object({
      group: z.string().nullable(),
      requests: z.number().int().nonnegative(),
      cost_micros: z.string().regex(/^\d+$/),
      charged_micros: z.string().regex(/^\d+$/),
    }),
  ),
});

/** One key's row from GET /admin/usage?group_by=key, or undefined if absent or malformed. */
function usageGroup(
  body: unknown,
  keyId: string,
): { requests: number; cost: bigint; charged: bigint } | undefined {
  const parsed = UsageBody.safeParse(body);
  const g = parsed.success ? parsed.data.groups.find((x) => x.group === keyId) : undefined;
  return g === undefined
    ? undefined
    : { requests: g.requests, cost: BigInt(g.cost_micros), charged: BigInt(g.charged_micros) };
}

export const writeReport = (path: string, text: string): void => {
  writeFileSync(path, text);
};

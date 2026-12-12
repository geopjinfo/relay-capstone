import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { AdminController, AdminReply } from '../../src/controllers/admin-controller.js';
import type {
  ExternalKeyController,
  KeyReply,
} from '../../src/controllers/external-key-controller.js';

const LEAK = 'prism_leak-leak-leak';
const RUN_LEAK = 'prk_leak';
const internal = { error: { code: 'internal', message: 'internal error' } };
const TOKEN = randomUUID();
const auth = { authorization: `Bearer ${TOKEN}` };
const silent = () => pino({ level: 'silent' });

function capture() {
  const lines: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) });
  return { lines, logger };
}

const chat = { completions: vi.fn() };

describe('run key response schema (#430, D-2963)', () => {
  const good = { keyId: 'run:ws_a', key: `prk_${'A'.repeat(43)}` };
  const mint = (body: { keyId: string; key: string }, logger = silent()) => {
    const app = buildApp({
      logger,
      chat,
      runKeys: { adminToken: TOKEN, service: { mint: () => Promise.resolve(body) } },
    });
    const run = () =>
      app.inject({ method: 'POST', url: '/admin/workspaces/ws_a/run-key', headers: auth });
    return { app, run };
  };

  it('REQ-416: a run key mint body that drifts answers 500 without echoing the key', async () => {
    const { lines, logger } = capture();
    const { app, run } = mint({ ...good, key: RUN_LEAK }, logger);
    try {
      const reply = await run();
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toEqual(internal);
      expect(reply.body).not.toContain(RUN_LEAK);
      const out = lines.join('\n');
      expect(out).toContain('key:invalid_format');
      expect(out).not.toContain(RUN_LEAK);
    } finally {
      await app.close();
    }
  });

  it('REQ-416: an extra field named after the key logs its path only, never the field name', async () => {
    const { lines, logger } = capture();
    const withExtra = { ...good, [RUN_LEAK]: 1 };
    const { app, run } = mint(withExtra, logger);
    try {
      const reply = await run();
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toEqual(internal);
      const out = lines.join('\n');
      expect(out).toContain(':unrecognized_keys');
      expect(out).not.toContain(RUN_LEAK);
      expect(reply.body).not.toContain(RUN_LEAK);
    } finally {
      await app.close();
    }
  });

  it('REQ-416: a valid mint goes out unchanged', async () => {
    const { app, run } = mint(good);
    try {
      const reply = await run();
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual(good);
    } finally {
      await app.close();
    }
  });
});

describe('external key response schemas (#430, D-2963)', () => {
  const key = {
    id: `ext_${randomUUID()}`,
    label: 'ci',
    routes: ['conn/model'],
    rpm_limit: 60,
    monthly_budget_micros: '1000000',
    spent_this_month_micros: '0',
    created_at: '2026-12-12T10:00:00.000Z',
    revoked_at: null,
  };
  const minted = { ...key, key: `prism_${'B'.repeat(43)}` };
  const base = '/admin/workspaces/ws_a/gateway-keys';

  const serve = (
    replies: { list?: KeyReply; mint?: KeyReply; revoke?: KeyReply },
    logger = silent(),
  ) => {
    const controller: ExternalKeyController = {
      list: () => Promise.resolve(replies.list ?? { status: 200, body: { keys: [] } }),
      mint: () => Promise.resolve(replies.mint ?? { status: 201, body: minted }),
      revoke: () => Promise.resolve(replies.revoke ?? { status: 200, body: key }),
    };
    return buildApp({ logger, chat, externalKeys: { adminToken: TOKEN, controller } });
  };

  it('REQ-423: list, mint (201) and revoke valid bodies go out unchanged', async () => {
    const app = serve({ list: { status: 200, body: { keys: [key] } } });
    try {
      const list = await app.inject({ method: 'GET', url: base, headers: auth });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual({ keys: [key] });
      const mint = await app.inject({ method: 'POST', url: base, headers: auth, payload: {} });
      expect(mint.statusCode).toBe(201);
      expect(mint.json()).toEqual(minted);
      const url = `${base}/${key.id}/revoke`;
      const revoke = await app.inject({ method: 'POST', url, headers: auth });
      expect(revoke.statusCode).toBe(200);
      expect(revoke.json()).toEqual(key);
    } finally {
      await app.close();
    }
  });

  it('REQ-423: a drifted mint body answers 500; neither the response nor the log holds the key', async () => {
    const { lines, logger } = capture();
    const app = serve({ mint: { status: 201, body: { ...minted, key: LEAK } } }, logger);
    try {
      const reply = await app.inject({ method: 'POST', url: base, headers: auth, payload: {} });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toEqual(internal);
      expect(reply.body).not.toContain(LEAK);
      const out = lines.join('\n');
      expect(out).toContain('key:invalid_format');
      expect(out).not.toContain(LEAK);
    } finally {
      await app.close();
    }
  });

  it('REQ-423: error bodies keep the default serializer', async () => {
    const body = { error: { code: 'not_found', message: 'key not found' } };
    const app = serve({ revoke: { status: 404, body } });
    try {
      const url = `${base}/${key.id}/revoke`;
      const reply = await app.inject({ method: 'POST', url, headers: auth });
      expect(reply.statusCode).toBe(404);
      expect(reply.json()).toEqual(body);
    } finally {
      await app.close();
    }
  });
});

describe('admin log, capture and usage response schemas (#430, D-2963)', () => {
  const row = {
    id: randomUUID(),
    created_at: '2026-12-12T10:00:00.123456Z',
    key_id: null,
    route: 'smart',
    connection: 'conn',
    model: 'vendor/chat',
    status: 200,
    error_code: null,
    prompt_tokens: 3,
    completion_tokens: 4,
    cost_micros: '12',
    fallback: false,
    cache_hit: false,
    latency_ms: 20,
    trace_id: null,
    otel_trace_id: null,
    run_id: null,
    step_seq: null,
    cache: 'miss',
    route_reason: null,
    attempts: 1,
    charged_micros: '12',
    charge_status: 'settled',
    replayed: false,
  };
  const setting = { enabled: true, retention_days: 7, updated_at: '2026-12-12T10:00:00.123456Z' };
  const content = {
    request_id: randomUUID(),
    created_at: '2026-12-12T10:00:00.123456Z',
    messages: [{ role: 'user', content: 'hi' }],
    answer: null,
  };
  const sums = {
    requests: 1,
    errors: 0,
    fallbacks: 0,
    cache_hits: 0,
    cache_lookups: 1,
    cache_hit_rate: 0,
    prompt_tokens: '3',
    completion_tokens: '4',
    cost_micros: '12',
    charged_micros: '12',
  };
  const usage = {
    from: '2026-12-01T00:00:00.000Z',
    to: '2026-12-12T00:00:00.000Z',
    group_by: 'model',
    groups: [{ group: 'vendor/chat', ...sums }],
    totals: sums,
    truncated: false,
  };
  const contentUrl = `/admin/requests/${content.request_id}/content`;

  const serve = (reply: AdminReply, logger = silent()) => {
    const answer = () => Promise.resolve(reply);
    const admin: AdminController = {
      requests: answer,
      usage: answer,
      capture: answer,
      setCapture: answer,
      removeCapture: answer,
      content: answer,
    };
    return buildApp({ logger, chat, admin });
  };
  const ok = (body: unknown): AdminReply => ({ status: 200, body });

  it('REQ-419: /admin/requests valid page unchanged, a drifted row answers 500 logging issue paths only', async () => {
    const page = { requests: [row], next_cursor: null };
    const app = serve(ok(page));
    try {
      const reply = await app.inject({ method: 'GET', url: '/admin/requests', headers: auth });
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual(page);
    } finally {
      await app.close();
    }
    const { lines, logger } = capture();
    const bad = serve(ok({ requests: [{ ...row, cost_micros: LEAK }], next_cursor: null }), logger);
    try {
      const reply = await bad.inject({ method: 'GET', url: '/admin/requests', headers: auth });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toMatchObject(internal);
      expect(reply.body).not.toContain(LEAK);
      const out = lines.join('\n');
      expect(out).toContain('requests.0.cost_micros:invalid_format');
      expect(out).not.toContain(LEAK);
    } finally {
      await bad.close();
    }
  });

  it('REQ-424: capture get, put, delete and content valid bodies go out unchanged; a drift answers 500', async () => {
    const cases = [
      { method: 'GET', url: '/admin/capture', body: setting },
      { method: 'PUT', url: '/admin/capture', body: { before: setting, after: setting } },
      { method: 'DELETE', url: '/admin/capture', body: { removed: true } },
      { method: 'GET', url: contentUrl, body: content },
    ] as const;
    for (const c of cases) {
      const app = serve(ok(c.body));
      try {
        const reply = await app.inject({ method: c.method, url: c.url, headers: auth });
        expect(reply.statusCode).toBe(200);
        expect(reply.json()).toEqual(c.body);
      } finally {
        await app.close();
      }
    }
    const { lines, logger } = capture();
    const drift = { ...content, messages: [{ role: 'user', content: LEAK, extra: 1 }] };
    const bad = serve(ok(drift), logger);
    try {
      const reply = await bad.inject({ method: 'GET', url: contentUrl, headers: auth });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toMatchObject(internal);
      expect(reply.body).not.toContain(LEAK);
      const out = lines.join('\n');
      expect(out).toContain('messages.0:unrecognized_keys');
      expect(out).not.toContain(LEAK);
    } finally {
      await bad.close();
    }
  });

  it('REQ-530: /admin/usage valid body unchanged; a drifted body answers 500', async () => {
    const url = '/admin/usage?from=2026-12-01T00:00:00Z&to=2026-12-12T00:00:00Z&group_by=model';
    const app = serve(ok(usage));
    try {
      const reply = await app.inject({ method: 'GET', url, headers: auth });
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual(usage);
    } finally {
      await app.close();
    }
    const bad = serve(ok({ ...usage, totals: { ...sums, cost_micros: 12 } }));
    try {
      const reply = await bad.inject({ method: 'GET', url, headers: auth });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toMatchObject(internal);
    } finally {
      await bad.close();
    }
  });
});

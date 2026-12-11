import { describe, expect, it } from 'vitest';
import { captureText, MASKED_REF, maskSecretRefs } from '../../src/domain/secret-refs.js';
import {
  CAPTURE_CHECK_MS,
  createGatewayService,
  type ChatRequest,
} from '../../src/services/gateway-service.js';
import type { CapturedBody, CaptureStore } from '../../src/domain/ports.js';
import {
  failed,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  VKEY,
} from '../support/fakes.js';

const PROMPT = 'Classify: {"note":"hi","token":{"$secret":"stripe_key"}}';

function request(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    apiKey: KEY,
    model: 'fast',
    messages: [
      { role: 'system', content: 'JSON only' },
      { role: 'user', content: PROMPT },
    ],
    maxTokens: 100,
    body: { messages: [{ role: 'user', content: PROMPT }], temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: 'run_1:1',
    traceId: undefined,
    otelTraceId: undefined,
    ...over,
  };
}

function store(enabled: boolean | 'throw' | ((workspaceId: string) => boolean)) {
  const bodies: CapturedBody[] = [];
  let reads = 0;
  const asked: string[] = [];
  const capture: CaptureStore = {
    settings(workspaceId) {
      reads += 1;
      asked.push(workspaceId);
      if (enabled === 'throw') return Promise.reject(new Error('connection lost'));
      const on = typeof enabled === 'function' ? enabled(workspaceId) : enabled;
      return Promise.resolve({ enabled: on, retentionDays: 7 });
    },
    write(b) {
      bodies.push(b);
      return Promise.resolve();
    },
    purge: () => Promise.resolve(0),
  };
  return { capture, bodies, asked, reads: () => reads };
}

function gateway(
  capture: CaptureStore | undefined,
  results = [ok('{"category":"question"}')],
  keys = fakeKeys(),
) {
  const clock = { t: 0 };
  const warnings: string[] = [];
  const log = memoryLog();
  let n = 0;
  const g = createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 256, holdGraceMs: 30_000 },
    {
      keys,
      meter: fakeMeter(),
      upstream: scriptedUpstream(results),
      requests: log,
      ...(capture === undefined ? {} : { capture }),
      log: { warn: (_f, msg) => warnings.push(msg), info: () => undefined },
      newId: () => `req-${String((n += 1))}`,
      now: () => clock.t,
    },
  );
  return { g, clock, warnings, log };
}

describe('prompt capture (REQ-419 part three)', () => {
  it('REQ-419: with capture off, the gateway stores no prompt or answer', async () => {
    const off = store(false);
    await gateway(off.capture).g.chat(request());
    expect(off.bodies).toEqual([]);
    // No store wired at all is off too.
    expect((await gateway(undefined).g.chat(request())).status).toBe(200);
  });

  it('REQ-419: with capture on, it stores the messages and answer against the log row, references masked', async () => {
    const on = store(true);
    const { g, log } = gateway(on.capture);
    await g.chat(request());
    expect(on.bodies).toEqual([
      {
        requestId: log.rows[0]?.id,
        // An unscoped key's calls belong to the default workspace, as its log rows do.
        workspaceId: 'ws_default',
        messages: [
          { role: 'system', content: 'JSON only' },
          { role: 'user', content: `Classify: {"note":"hi","token":${MASKED_REF}}` },
        ],
        answer: '{"category":"question"}',
      },
    ]);
    expect(JSON.stringify(on.bodies)).not.toContain('stripe_key');
  });

  it('REQ-419: a failed call keeps its prompt with no answer; an unauthenticated one keeps nothing', async () => {
    const on = store(true);
    await gateway(on.capture, [failed('rejected', 400)]).g.chat(request());
    expect(on.bodies).toMatchObject([{ answer: null }]);
    const anon = store(true);
    await gateway(anon.capture).g.chat(request({ apiKey: undefined }));
    expect(anon.bodies).toEqual([]);
  });

  it('REQ-419: the toggle is read at most once per check window, and a failed read means off', async () => {
    const on = store(true);
    const { g, clock } = gateway(on.capture, [ok(), ok(), ok()]);
    await g.chat(request());
    await g.chat(request());
    expect(on.reads()).toBe(1);
    clock.t += CAPTURE_CHECK_MS;
    await g.chat(request());
    expect(on.reads()).toBe(2);

    const broken = store('throw');
    const b = gateway(broken.capture);
    expect((await b.g.chat(request())).status).toBe(200);
    expect(broken.bodies).toEqual([]);
    expect(b.warnings).toContain('capture settings read failed; not capturing');
  });

  it('REQ-419: a lost capture write keeps the reply and logs no text; a lost log row stores no body', async () => {
    const failing: CaptureStore = {
      settings: () => Promise.resolve({ enabled: true, retentionDays: 7 }),
      write: () =>
        Promise.reject(Object.assign(new Error(`bad text ${PROMPT}`), { code: '22P05' })),
      purge: () => Promise.resolve(0),
    };
    const fields: unknown[] = [];
    const g = createGatewayService(
      { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 256, holdGraceMs: 30_000 },
      {
        keys: fakeKeys(),
        meter: fakeMeter(),
        upstream: scriptedUpstream([ok()]),
        requests: memoryLog(),
        capture: failing,
        log: { warn: (f) => fields.push(f), info: () => undefined },
        newId: () => 'req-1',
        now: () => 0,
      },
    );
    expect((await g.chat(request())).status).toBe(200);
    expect(fields).toEqual([{ code: '22P05', request_id: 'req-1' }]);

    const on = store(true);
    const lostRow = createGatewayService(
      { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 256, holdGraceMs: 30_000 },
      {
        keys: fakeKeys(),
        meter: fakeMeter(),
        upstream: scriptedUpstream([ok()]),
        requests: { write: () => Promise.reject(new Error('connection lost')) },
        capture: on.capture,
        log: { warn: () => undefined, info: () => undefined },
        newId: () => 'req-2',
        now: () => 0,
      },
    );
    expect((await lostRow.chat(request())).status).toBe(200);
    expect(on.bodies).toEqual([]);
  });

  it('REQ-424: stored text has emails, phone numbers and card numbers masked, with no redaction block from any workflow', async () => {
    const on = store(true);
    const prompt = 'Refund ana@example.com, call +44 20 7946 0958, card 4242 4242 4242 4242';
    const { g } = gateway(on.capture, [ok('Done for ana@example.com, card 4111-1111-1111-1111')]);
    await g.chat(request({ messages: [{ role: 'user', content: prompt }] }));
    expect(on.bodies).toMatchObject([
      {
        messages: [{ role: 'user', content: 'Refund [email], call [phone], card [card]' }],
        answer: 'Done for [email], card [card]',
      },
    ]);
    const stored = JSON.stringify(on.bodies);
    for (const raw of ['ana@example.com', '7946', '4242', '4111'])
      expect(stored).not.toContain(raw);
  });

  it('REQ-424: the scrub leaves ids, dates and masked references as they are', () => {
    const text = `order 12345 67890 at 2026-12-05 10:30, ${MASKED_REF}, ref {"$secret":"ops@example.com"}`;
    expect(captureText(text)).toBe(
      `order 12345 67890 at 2026-12-05 10:30, ${MASKED_REF}, ref ${MASKED_REF}`,
    );
  });

  it('REQ-424: a scrub next to an astral character never leaves half a surrogate pair', () => {
    const astral = '\u{1F600}';
    for (const text of [
      `${astral.repeat(40)}ana@example.com`,
      `${astral}4242 4242 4242 4242${astral}`,
      `${'x'.repeat(70)}${astral}@example.com`,
    ]) {
      const out = captureText(text);
      expect(out).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
    expect(captureText(`${astral}ana@example.com`)).toBe(`${astral}[email]`);
  });

  it('REQ-419: text jsonb cannot hold is replaced, so the write never fails on it', () => {
    expect(captureText('a\u0000b\ud800c')).toBe('a\ufffdb\ufffdc');
    expect(captureText('ok \ud83d\ude00')).toBe('ok \ud83d\ude00');
  });

  it('REQ-419: masks every reference shape, escaped quotes included, and leaves other JSON alone', () => {
    const nested = JSON.stringify({ payload: JSON.stringify({ $secret: 'STRIPE_KEY' }) });
    expect(maskSecretRefs(nested)).toBe(
      JSON.stringify({ payload: JSON.stringify({ $secret: '[Redacted]' }) }),
    );
    const pretty = JSON.stringify({ p: JSON.stringify({ $secret: 'K' }, null, 2) });
    expect(maskSecretRefs(pretty)).not.toContain('"K');
    const twice = JSON.stringify({ a: nested });
    expect(maskSecretRefs(twice)).not.toContain('STRIPE_KEY');
    expect(maskSecretRefs('{"$secret":"a"} and { "$secret" : "b\\"c" }')).toBe(
      `${MASKED_REF} and ${MASKED_REF}`,
    );
    expect(maskSecretRefs('{"secret":"a","$secretive":"b"}')).toBe(
      '{"secret":"a","$secretive":"b"}',
    );
  });
});

describe('prompt capture per workspace (REQ-424 part five)', () => {
  const OTHER = 'pk_test_fedcba9876543210fedcba9876543210';

  it("REQ-424: an unscoped key's call follows the default workspace's switch and a workspace key's call its own", async () => {
    const on = store((ws) => ws === 'ws_default');
    const keys = fakeKeys({ [KEY]: VKEY, [OTHER]: { ...VKEY, id: 'k2', workspaceId: 'ws_b' } });
    const { g } = gateway(on.capture, [ok(), ok()], keys);
    await g.chat(request());
    await g.chat(request({ apiKey: OTHER, model: 'fast' }));
    expect(on.asked).toEqual(['ws_default', 'ws_b']);
    expect(on.bodies.map((b) => b.workspaceId)).toEqual(['ws_default']);
  });

  it("REQ-424: the switch is cached per workspace, so one workspace turning on never reuses another's answer", async () => {
    const on = store((ws) => ws === 'ws_b');
    const keys = fakeKeys({ [KEY]: VKEY, [OTHER]: { ...VKEY, id: 'k2', workspaceId: 'ws_b' } });
    const { g } = gateway(on.capture, [ok(), ok(), ok(), ok()], keys);
    await g.chat(request());
    await g.chat(request({ apiKey: OTHER }));
    await g.chat(request());
    await g.chat(request({ apiKey: OTHER }));
    expect(on.asked).toEqual(['ws_default', 'ws_b']);
    expect(on.bodies.map((b) => b.workspaceId)).toEqual(['ws_b', 'ws_b']);
  });
});

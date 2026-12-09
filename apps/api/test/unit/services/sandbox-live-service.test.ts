import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { SimulationEvent, type SimulateRequest } from '@relay/contract';
import type {
  AuditRepository,
  NewAuditEvent,
  SimulationCall,
  SimulationShortfall,
  SimulationSpendRepository,
  UnitOfWork,
} from '@relay/db';
import { loadCatalog } from '@relay/engine';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import {
  ROUTE_COMPLETE_MAX_CHARS,
  type RouteCompleteRequest,
  type RouteCompleteResult,
} from '../../../src/lib/gateway-schemas.js';
import type { AiDefaultRouteService } from '../../../src/services/ai-default-route-service.js';
import type { AiRouteService } from '../../../src/services/ai-route-service.js';
import { fail, ok, type Result } from '../../../src/services/result.js';
import {
  createSandboxLiveService,
  LIVE_MAX_CALLS,
} from '../../../src/services/sandbox-live-service.js';
import { createSandboxService } from '../../../src/services/sandbox-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const WS = 'ws_live';
const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_editor',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const SCHEMA = {
  type: 'object',
  properties: { label: { type: 'string', enum: ['spam', 'ham'] } },
  required: ['label'],
  additionalProperties: false,
};
const aiNode = (id: string, next: string | null) => ({
  id,
  type: 'ai' as const,
  params: { prompt: 'Label {{trigger.body.text}}', output_schema: SCHEMA },
  next,
});
const notify = {
  id: 'tell',
  type: 'notify' as const,
  params: { channel: 'chat', to: '#x', message: 'labelled' },
  next: null,
};
const request = (extra: Partial<SimulateRequest['definition']> = {}): SimulateRequest => ({
  definition: {
    id: 'wf_live',
    name: 'live',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: 10, timeout_seconds: 60, max_ai_tokens: 10_000 },
    nodes: [aiNode('first', 'second'), aiNode('second', 'tell'), notify],
    ...extra,
  },
  trigger: { body: { text: 'win a prize' } },
  // Live simulations ignore ai fixtures.
  ai: { first: { answer: { label: 'ham' } } },
});

const answered = (alias: string, text: string): RouteCompleteResult => ({
  alias,
  ok: true,
  status: 200,
  latencyMs: 40,
  connectionId: 'conn_1',
  model: 'gpt-4.1-mini-2025-04-14',
  fallback: false,
  text,
  finishReason: 'stop',
  usage: { prompt: 90, completion: 5 },
});

function harness(opts: {
  readonly defaultRoute?: string | null;
  readonly complete?: (alias: string) => Result<RouteCompleteResult>;
  readonly auditFails?: boolean;
  readonly books?: {
    readonly book: boolean;
    readonly budgets: boolean;
    /** Budget answers for each check in turn; past the list, every budget has room. */
    readonly full?: readonly (SimulationShortfall | null | Error)[];
    readonly bookFails?: boolean;
  };
}) {
  const rows: NewAuditEvent[] = [];
  const audit: AuditRepository = {
    append(e) {
      if (opts.auditFails === true) return Promise.reject(new Error('audit insert refused'));
      rows.push(e);
      return Promise.resolve();
    },
  };
  const uow: UnitOfWork<{ audit: AuditRepository }> = { transaction: (fn) => fn({ audit }) };
  const complete = vi.fn<
    (ws: string, alias: string, input: RouteCompleteRequest) => Promise<Result<RouteCompleteResult>>
  >((_ws, alias) =>
    Promise.resolve(
      opts.complete?.(alias) ?? ok(answered(alias, JSON.stringify({ label: 'spam' }))),
    ),
  );
  const routes: Pick<AiRouteService, 'complete'> = { complete };
  const defaultRoute: Pick<AiDefaultRouteService, 'get'> = {
    get: () => Promise.resolve(ok({ route: opts.defaultRoute ?? null, version: 1 })),
  };
  const booked: SimulationCall[] = [];
  const checks: [string, string][] = [];
  const fullAnswers = [...(opts.books?.full ?? [])];
  const spend: SimulationSpendRepository = {
    fullBudget(workflowId, simulationId) {
      checks.push([workflowId, simulationId]);
      const next = fullAnswers.shift() ?? null;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    book(c) {
      if (opts.books?.bookFails === true) return Promise.reject(new Error('insert refused'));
      booked.push(c);
      return Promise.resolve(true);
    },
  };
  const service = createSandboxLiveService({
    sandbox: createSandboxService({ catalog, validation: { aiRoutes: true } }),
    routes,
    defaultRoute,
    uow: () => uow,
    newSimulationId: () => 'run_sim_test',
    ...(opts.books === undefined
      ? {}
      : {
          books: {
            book: opts.books.book,
            budgets: opts.books.budgets,
            uow: () => ({ transaction: (fn) => fn({ spend }) }),
          },
        }),
  });
  return { rows, complete, service, booked, checks };
}

async function events(res: Promise<Result<readonly unknown[]>>) {
  const result = await res;
  if (!result.ok) throw new Error(`simulation refused: ${result.error.code}`);
  return result.value.map((e) => SimulationEvent.parse(e));
}
const stepsOf = (list: readonly SimulationEvent[]) =>
  list.filter((e): e is Extract<SimulationEvent, { type: 'step' }> => e.type === 'step');

describe('live simulations (REQ-338)', () => {
  it("REQ-338: each ai step calls its own route, else the workspace default, through the api's thread; one audit row", async () => {
    const h = harness({ defaultRoute: 'house' });
    const list = await events(
      h.service.simulate(WS, request({ ai_routes: { second: 'triage' } }), SOURCE, log),
    );
    expect(stepsOf(list).map((s) => [s.node_id, s.status, s.output])).toEqual([
      ['first', 'succeeded', { label: 'spam' }],
      ['second', 'succeeded', { label: 'spam' }],
      ['tell', 'succeeded', expect.anything()],
    ]);
    expect(h.complete.mock.calls.map(([ws, alias]) => [ws, alias])).toEqual([
      [WS, 'house'],
      [WS, 'triage'],
    ]);
    const [, , input] = h.complete.mock.calls[0] ?? [];
    expect(input).toMatchObject({ temperature: 0, maxTokens: 1_024 });
    expect(input?.messages.at(-1)).toEqual({ role: 'user', content: 'Label win a prize' });
    expect(stepsOf(list)[0]?.ai_calls).toEqual([
      expect.objectContaining({ modelReturned: 'gpt-4.1-mini-2025-04-14' }),
    ]);
    expect(h.rows).toEqual([
      expect.objectContaining({
        actorType: 'user',
        actorId: 'usr_editor',
        area: 'workflows',
        action: 'sandbox_live_ai',
        targetType: 'simulation',
        summary: {
          calls: 2,
          failed_calls: 0,
          in_flight: 0,
          routes: ['house', 'triage'],
          simulation_id: 'run_sim_test',
          end_status: 'succeeded',
        },
      }),
    ]);
  });

  it('REQ-338: a step with no route and no default fails invalid_request without a call or an audit row', async () => {
    const h = harness({});
    const list = await events(h.service.simulate(WS, request(), SOURCE, log));
    expect(stepsOf(list)).toMatchObject([
      { node_id: 'first', status: 'failed', error: { code: 'invalid_request' } },
    ]);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.rows).toEqual([]);
  });

  it('REQ-338: no run key fails the step ai_run_key_missing; a gateway error answer is an upstream_http failure', async () => {
    const noKey = harness({
      defaultRoute: 'house',
      complete: () => fail('run_key_missing', 'no key'),
    });
    expect(stepsOf(await events(noKey.service.simulate(WS, request(), SOURCE, log)))).toMatchObject(
      [{ node_id: 'first', status: 'failed', error: { code: 'ai_run_key_missing' } }],
    );
    const refused = harness({
      defaultRoute: 'house',
      complete: (alias) =>
        ok({
          alias,
          ok: false,
          status: 400,
          latencyMs: 5,
          error: { code: 'invalid_request', message: 'bad' },
        }),
    });
    expect(
      stepsOf(await events(refused.service.simulate(WS, request(), SOURCE, log))),
    ).toMatchObject([
      {
        node_id: 'first',
        status: 'failed',
        error: {
          code: 'upstream_http',
          message: 'route house answered invalid_request',
        },
      },
    ]);
    expect(refused.rows).toMatchObject([{ summary: { calls: 1, failed_calls: 1 } }]);
  });

  it(`REQ-338: at most ${String(LIVE_MAX_CALLS)} model calls per simulation: a step that might pass them fails ai_budget_exceeded`, async () => {
    const h = harness({ defaultRoute: 'house' });
    // Ten ai steps of one call each: the tenth would start with 9 spent and room for no repair.
    const nodes = Array.from({ length: 10 }, (_, i) =>
      aiNode(`ai${String(i + 1)}`, i === 9 ? null : `ai${String(i + 2)}`),
    );
    const list = await events(
      h.service.simulate(
        WS,
        request({
          entry: 'ai1',
          nodes,
          limits: { max_steps: 20, timeout_seconds: 60, max_ai_tokens: 100_000 },
        }),
        SOURCE,
        log,
      ),
    );
    expect(h.complete).toHaveBeenCalledTimes(9);
    expect(stepsOf(list).at(-1)).toMatchObject({
      node_id: 'ai10',
      status: 'failed',
      error: {
        code: 'ai_budget_exceeded',
        message: 'the simulation has used 9 of its 10 live model calls',
      },
    });
    expect(h.rows).toMatchObject([{ summary: { calls: 9, end_status: 'failed' } }]);
  });

  it('REQ-338: an unreachable gateway retries within the cap; an oversized answer and an oversized prompt never retry', async () => {
    const down = harness({
      defaultRoute: 'house',
      complete: () => fail('internal_error', 'Internal error'),
    });
    const tried = stepsOf(await events(down.service.simulate(WS, request(), SOURCE, log)));
    expect(tried[0]).toMatchObject({ status: 'retry', error: { code: 'upstream_network' } });
    expect(down.complete.mock.calls.length).toBeGreaterThan(1);
    expect(down.complete.mock.calls.length).toBeLessThanOrEqual(LIVE_MAX_CALLS);

    const huge = harness({
      defaultRoute: 'house',
      complete: (alias) =>
        ok({
          alias,
          ok: false,
          status: 502,
          latencyMs: 5,
          error: { code: 'answer_too_large', message: 'too long' },
        }),
    });
    expect(stepsOf(await events(huge.service.simulate(WS, request(), SOURCE, log)))).toMatchObject([
      { status: 'failed', error: { code: 'upstream_http' } },
    ]);
    expect(huge.complete).toHaveBeenCalledTimes(1);

    const long = harness({ defaultRoute: 'house' });
    const big = request();
    const list = await events(
      long.service.simulate(
        WS,
        { ...big, trigger: { body: { text: 'x'.repeat(70_000) } } },
        SOURCE,
        log,
      ),
    );
    expect(stepsOf(list)).toMatchObject([{ status: 'failed', error: { code: 'invalid_request' } }]);
    expect(long.complete).not.toHaveBeenCalled();
  });

  it('REQ-338: a lost audit row still answers the simulation', async () => {
    const h = harness({ defaultRoute: 'house', auditFails: true });
    const lines: string[] = [];
    const caught = pino({ level: 'error' }, { write: (line: string) => lines.push(line) });
    const list = await events(h.service.simulate(WS, request(), SOURCE, caught));
    expect(list.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
    expect(h.complete).toHaveBeenCalledTimes(2);
    const logged = lines.map((l): unknown => JSON.parse(l));
    expect(logged).toEqual([
      expect.objectContaining({
        msg: 'live simulation unaudited',
        workspace_id: WS,
        calls: 2,
        failed_calls: 0,
        in_flight: 0,
      }),
    ]);
  });

  it('REQ-338: a call still out when the simulation ends is audited in flight, not failed', async () => {
    let answerFirst: (r: Result<RouteCompleteResult>) => void = () => undefined;
    const rows: NewAuditEvent[] = [];
    const audit: AuditRepository = {
      append(e) {
        rows.push(e);
        return Promise.resolve();
      },
    };
    let n = 0;
    const service = createSandboxLiveService({
      // Stands in for a simulation whose deadline passed with its second call still out.
      sandbox: {
        simulate: async (_req, _log, bridge) => {
          if (bridge === undefined) throw new Error('a live simulation has a bridge');
          const call = (id: number) => ({
            id,
            nodeId: 'first',
            messages: [{ role: 'user' as const, content: 'hi' }],
            maxTokens: 64,
            temperature: 0,
          });
          await bridge.complete(call(1));
          void bridge.complete(call(2));
          await vi.waitFor(() => {
            expect(n).toBe(2);
          });
          return ok([]);
        },
      },
      routes: {
        complete: (_ws, alias) => {
          n += 1;
          if (n === 1) return Promise.resolve(ok(answered(alias, '{}')));
          return new Promise((resolve) => {
            answerFirst = resolve;
          });
        },
      },
      defaultRoute: { get: () => Promise.resolve(ok({ route: 'house', version: 1 })) },
      uow: () => ({ transaction: (fn) => fn({ audit }) }),
    });
    await service.simulate(WS, request(), SOURCE, log);
    expect(rows.map((r) => r.action)).toEqual(['sandbox_live_ai']);
    expect(rows[0]?.summary).toMatchObject({ calls: 2, failed_calls: 0, in_flight: 1 });
    answerFirst(ok(answered('house', '{}')));
  });

  it('REQ-338: answers made before any call reach the gateway say so, so the cap skips them', async () => {
    const call = (nodeId: string, content: string) => ({
      id: 1,
      nodeId,
      messages: [{ role: 'user' as const, content }],
      maxTokens: 64,
      temperature: 0,
    });
    const answersFor = async (
      defaultRoute: Pick<AiDefaultRouteService, 'get'>['get'],
      calls: ReturnType<typeof call>[],
    ) => {
      const answers: unknown[] = [];
      const complete = vi.fn(() => Promise.reject(new Error('nothing is sent')));
      const service = createSandboxLiveService({
        sandbox: {
          simulate: async (_req, _log, bridge) => {
            if (bridge === undefined) throw new Error('a live simulation has a bridge');
            for (const c of calls) answers.push(await bridge.complete(c));
            return ok([]);
          },
        },
        routes: { complete },
        defaultRoute: { get: defaultRoute },
        uow: () => ({ transaction: (fn) => fn({ audit: { append: () => Promise.resolve() } }) }),
      });
      await service.simulate(WS, request({ ai_routes: { second: 'triage' } }), SOURCE, log);
      expect(complete).not.toHaveBeenCalled();
      return answers;
    };
    // No route on the step and no default.
    expect(
      await answersFor(
        () => Promise.resolve(ok({ route: null, version: 1 })),
        [call('first', 'hi')],
      ),
    ).toEqual([
      expect.objectContaining({ kind: 'refused', code: 'invalid_request', unsent: true }),
    ]);
    // A named route, but a prompt over the gateway's limits.
    expect(
      await answersFor(
        () => Promise.resolve(ok({ route: 'house', version: 1 })),
        [call('second', 'x'.repeat(ROUTE_COMPLETE_MAX_CHARS + 1))],
      ),
    ).toEqual([
      expect.objectContaining({ kind: 'refused', code: 'invalid_request', unsent: true }),
    ]);
    // The default route couldn't be read, as an answer or as a throw.
    expect(
      await answersFor(
        () => Promise.resolve(fail('internal_error', 'read failed')),
        [call('first', 'hi')],
      ),
    ).toEqual([expect.objectContaining({ kind: 'failed', transient: true, unsent: true })]);
    expect(
      await answersFor(() => Promise.reject(new Error('pool gone')), [call('first', 'hi')]),
    ).toEqual([expect.objectContaining({ kind: 'failed', transient: true, unsent: true })]);
  });

  it('REQ-338: a gateway call that throws is audited as failed, not in flight', async () => {
    const rows: NewAuditEvent[] = [];
    const service = createSandboxLiveService({
      sandbox: {
        simulate: async (_req, _log, bridge) => {
          if (bridge === undefined) throw new Error('a live simulation has a bridge');
          await bridge
            .complete({
              id: 1,
              nodeId: 'first',
              messages: [{ role: 'user', content: 'hi' }],
              maxTokens: 64,
              temperature: 0,
            })
            .catch(() => undefined);
          return ok([]);
        },
      },
      routes: { complete: () => Promise.reject(new Error('socket hang up')) },
      defaultRoute: { get: () => Promise.resolve(ok({ route: 'house', version: 1 })) },
      uow: () => ({
        transaction: (fn) =>
          fn({
            audit: {
              append(e) {
                rows.push(e);
                return Promise.resolve();
              },
            },
          }),
      }),
    });
    await service.simulate(WS, request(), SOURCE, log);
    expect(rows[0]?.summary).toMatchObject({ calls: 1, failed_calls: 1, in_flight: 0 });
  });

  it('REQ-338: at most 2 live simulations run at once; a plain one still gets a slot', async () => {
    const sandbox = createSandboxService({ catalog, validation: { aiRoutes: true } });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      maxCalls: LIVE_MAX_CALLS,
      complete: async () => {
        await held;
        return {
          kind: 'answer' as const,
          text: JSON.stringify({ label: 'spam' }),
          model: 'm',
          finishReason: 'stop',
          usage: { prompt: 1, completion: 1 },
        };
      },
    };
    const first = sandbox.simulate(request(), log, slow);
    const second = sandbox.simulate(request(), log, slow);
    await vi.waitFor(() => undefined);
    const third = await sandbox.simulate(request(), log, slow);
    expect(third).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    const plain = await sandbox.simulate(request(), log);
    expect(plain.ok).toBe(true);
    release();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
  });

  it('REQ-338: a routed definition simulates on the plain route as it publishes', async () => {
    const sandbox = createSandboxService({ catalog, validation: { aiRoutes: true } });
    const res = await sandbox.simulate(request({ ai_routes: { first: 'triage' } }), log);
    expect(res.ok).toBe(true);
  });
});

describe("live simulations on Relay's books (REQ-338 part two)", () => {
  const FULL: SimulationShortfall = {
    scope: 'workflow',
    workflowId: 'wf_live',
    limitMicros: '1000000',
    spentMicros: '900000',
    heldMicros: '100000',
  };

  it('REQ-338: with the ledger on, each answered call is booked once under the simulation id, and the audit row counts them', async () => {
    const h = harness({ defaultRoute: 'house', books: { book: true, budgets: false } });
    await events(h.service.simulate(WS, request({ ai_routes: { second: 'triage' } }), SOURCE, log));
    expect(h.booked).toEqual([
      {
        workflowId: 'wf_live',
        simulationId: 'run_sim_test',
        callNo: 1,
        nodeId: 'first',
        route: 'house',
        modelReturned: 'gpt-4.1-mini-2025-04-14',
        promptTokens: 90,
        completionTokens: 5,
      },
      expect.objectContaining({ callNo: 2, nodeId: 'second', route: 'triage' }),
    ]);
    expect(h.checks).toEqual([]);
    expect(h.rows).toMatchObject([
      { summary: { calls: 2, booked_calls: 2, simulation_id: 'run_sim_test' } },
    ]);
  });

  it('REQ-338: a failed gateway answer books nothing; a booking that fails still answers and is counted out', async () => {
    const failed = harness({
      defaultRoute: 'house',
      books: { book: true, budgets: false },
      complete: (alias) =>
        ok({ alias, ok: false, status: 400, latencyMs: 5, error: { code: 'bad', message: 'x' } }),
    });
    await events(failed.service.simulate(WS, request(), SOURCE, log));
    expect(failed.booked).toEqual([]);

    const errors = vi.spyOn(log, 'error');
    const lost = harness({
      defaultRoute: 'house',
      books: { book: true, budgets: false, bookFails: true },
    });
    const list = await events(lost.service.simulate(WS, request(), SOURCE, log));
    expect(stepsOf(list).map((s) => s.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(lost.rows).toMatchObject([{ summary: { calls: 2, booked_calls: 0 } }]);
    expect(
      errors.mock.calls.filter(([, msg]) => msg === 'live simulation call unbooked'),
    ).toHaveLength(2);
    errors.mockRestore();
  });

  it('REQ-338: with budgets on, a full budget refuses the call unsent with ai_budget_exceeded, naming it', async () => {
    const h = harness({
      defaultRoute: 'house',
      books: { book: true, budgets: true, full: [FULL] },
    });
    const list = await events(h.service.simulate(WS, request(), SOURCE, log));
    expect(stepsOf(list)).toMatchObject([
      {
        node_id: 'first',
        status: 'failed',
        error: {
          code: 'ai_budget_exceeded',
          message:
            "the monthly AI budget of workflow wf_live is $1.000000, and $0.900000 spent and $0.100000 held by steps running now leave nothing for this simulation's next call",
        },
      },
    ]);
    expect(h.checks).toEqual([['wf_live', 'run_sim_test']]);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.booked).toEqual([]);
    // Nothing went out, so nothing is audited.
    expect(h.rows).toEqual([]);
  });

  it('REQ-338: each call is checked before it is sent, so a budget that fills mid-simulation stops the next call', async () => {
    const h = harness({
      defaultRoute: 'house',
      books: { book: true, budgets: true, full: [null, { ...FULL, scope: 'run', workflowId: '' }] },
    });
    const list = await events(h.service.simulate(WS, request(), SOURCE, log));
    expect(stepsOf(list)).toMatchObject([
      { node_id: 'first', status: 'succeeded' },
      { node_id: 'second', status: 'failed', error: { code: 'ai_budget_exceeded' } },
    ]);
    expect(stepsOf(list)[1]?.error?.message).toMatch(/^the AI cap on each run is/);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.booked).toHaveLength(1);
    expect(h.rows).toMatchObject([{ summary: { calls: 1, booked_calls: 1 } }]);
  });

  it('REQ-338: a budget read that fails sends nothing and retries like an outage', async () => {
    const h = harness({
      defaultRoute: 'house',
      books: { book: false, budgets: true, full: [new Error('pool gone')] },
    });
    const list = await events(h.service.simulate(WS, request(), SOURCE, log));
    // The step retries, reads again, finds room, and the simulation goes on.
    expect(stepsOf(list).map((s) => [s.node_id, s.status])).toEqual([
      ['first', 'retry'],
      ['first', 'succeeded'],
      ['second', 'succeeded'],
      ['tell', 'succeeded'],
    ]);
    // The failed read, its retry's read, then the second step's.
    expect(h.checks).toHaveLength(3);
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(h.rows).toMatchObject([{ summary: { calls: 2 } }]);
    expect(h.rows[0]?.summary).not.toHaveProperty('booked_calls');
  });

  it('REQ-338: with neither flag, nothing is read or booked', async () => {
    const h = harness({ defaultRoute: 'house', books: { book: false, budgets: false } });
    await events(h.service.simulate(WS, request(), SOURCE, log));
    expect(h.checks).toEqual([]);
    expect(h.booked).toEqual([]);
  });
});

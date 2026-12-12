import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { ClaimedEvalRun, EvalWorkRepository, ModelPrice, NewEvalResult } from '@relay/db';
import { loadCatalog, type AiProvider, type AiRequest, type AiResponse } from '@relay/engine';
import {
  createEvalRunner,
  modelRefusal,
  scoreCase,
  type EvalRunnerDeps,
} from '../../../src/services/eval-runner.js';
import { EVAL_FIRES_PER_PASS, EVAL_SCHEDULE_POLL_MS } from '../../../src/compose.js';
import { startWebhookLoop } from '../../../src/runner/webhook-loop.js';

// REQ-283 part two (D-1673): the worker runs each case through the ai executor with the case's
// input as the trigger body, scores exact matches on the expected fields, and stores each result
// under its lease, so a reclaimed run picks up where the last holder stopped.

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  required: ['category'],
};

function run(over: Partial<ClaimedEvalRun> = {}): ClaimedEvalRun {
  return {
    id: 'evr_00000000-0000-0000-0000-000000000001',
    workspaceId: 'ws_default',
    model: null,
    route: null,
    routeVersion: null,
    prompt: 'Classify: {{trigger.body.subject}}',
    outputSchema: SCHEMA,
    cases: [
      { id: 'refund', input: { subject: 'Refund please' }, expected: { category: 'billing' } },
      { id: 'crash', input: { subject: 'App crashes' }, expected: { category: 'bug' } },
    ],
    done: new Set(),
    ...over,
  };
}

interface FakeRepo extends EvalWorkRepository {
  readonly recorded: NewEvalResult[];
  readonly finished: unknown[];
  readonly released: string[];
  /** The order fireDue and claim were called in. */
  readonly calls: string[];
  held: boolean;
  fireError: Error | null;
}

function fakeRepo(claims: ClaimedEvalRun[], prices: Record<string, ModelPrice> = {}): FakeRepo {
  const repo: FakeRepo = {
    recorded: [],
    finished: [],
    released: [],
    calls: [],
    held: true,
    fireError: null,
    pinRoute: () => Promise.resolve(repo.held),
    defer: () => Promise.resolve(),
    claim: () => {
      repo.calls.push('claim');
      return Promise.resolve(claims.shift() ?? null);
    },
    fireDue: () => {
      repo.calls.push('fire');
      return repo.fireError === null
        ? Promise.resolve({ fired: [], failed: [] })
        : Promise.reject(repo.fireError);
    },
    heartbeat: () => Promise.resolve(repo.held),
    record: (_id, _owner, r) => {
      if (!repo.held) return Promise.resolve(false);
      repo.recorded.push(r);
      return Promise.resolve(true);
    },
    finish: (_id, _owner, outcome) => {
      repo.finished.push(outcome);
      return Promise.resolve(repo.held);
    },
    release: (id) => {
      repo.released.push(id);
      return Promise.resolve();
    },
    price: (model) =>
      Promise.resolve(Object.hasOwn(prices, model) ? (prices[model] ?? null) : null),
  };
  return repo;
}

function provider(answer: (req: AiRequest) => AiResponse | Promise<AiResponse>): {
  readonly p: AiProvider;
  readonly seen: AiRequest[];
} {
  const seen: AiRequest[] = [];
  return {
    seen,
    p: {
      complete: (req) => {
        seen.push(req);
        return Promise.resolve(answer(req));
      },
    },
  };
}

const reply = (text: string, model = 'mock-1'): AiResponse => ({
  text,
  model,
  usage: { prompt: 100, completion: 10 },
  finishReason: 'stop',
});

function deps(
  repo: EvalWorkRepository,
  p: AiProvider,
  over: Partial<EvalRunnerDeps> = {},
): EvalRunnerDeps {
  return {
    repo,
    provider: p,
    ai: { model: 'mock-1', maxTokens: 256, timeoutMs: 5_000, allowed: null },
    spec: catalog.node('ai'),
    owner: 'worker-a',
    leaseSeconds: 60,
    heartbeatMs: 20_000,
    shutdown: new AbortController().signal,
    log,
    ...over,
  };
}

const userText = (req: AiRequest): string => req.messages.at(-1)?.content ?? '';

describe('eval runner', () => {
  it('REQ-283: renders the prompt from the case input, scores each case and finishes the run', async () => {
    const repo = fakeRepo([run()], {
      'mock-1': { inputPerMillionMicros: 1_000_000n, outputPerMillionMicros: 3_000_000n },
    });
    const { p, seen } = provider(() => reply('{"category":"billing"}'));
    expect(await createEvalRunner(deps(repo, p)).pass()).toBe(1);

    expect(seen.map(userText)).toEqual(['Classify: Refund please', 'Classify: App crashes']);
    expect(seen.every((r) => r.model === 'mock-1' && r.temperature === 0)).toBe(true);
    expect(repo.recorded.map((r) => [r.caseIndex, r.caseId, r.outcome, r.mismatched])).toEqual([
      [0, 'refund', 'pass', []],
      [1, 'crash', 'fail', ['category']],
    ]);
    // 100 prompt tokens at $1/M plus 10 completion at $3/M: 130 micros.
    expect(repo.recorded[0]).toMatchObject({
      promptTokens: 100,
      completionTokens: 10,
      costMicros: 130n,
      modelReturned: 'mock-1',
      output: { category: 'billing' },
    });
    expect(repo.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-283: a reclaimed run skips cases that already have a result', async () => {
    const repo = fakeRepo([run({ done: new Set([0]) })]);
    const { p, seen } = provider(() => reply('{"category":"bug"}'));
    await createEvalRunner(deps(repo, p)).pass();
    expect(seen.map(userText)).toEqual(['Classify: App crashes']);
    expect(repo.recorded.map((r) => r.caseIndex)).toEqual([1]);
    // No price for the model: the case is stored unpriced, not as free.
    expect(repo.recorded[0]?.costMicros).toBeNull();
  });

  it('REQ-283: a reply that fails the schema twice is an error case, with both calls counted', async () => {
    const repo = fakeRepo([run({ cases: [run().cases[0] ?? fail()] })]);
    const { p, seen } = provider(() => reply('{"category":"refunds"}'));
    await createEvalRunner(deps(repo, p)).pass();
    expect(seen).toHaveLength(2);
    expect(repo.recorded[0]).toMatchObject({
      outcome: 'error',
      errorCode: 'ai_output_invalid',
      output: null,
      promptTokens: 200,
      completionTokens: 20,
    });
    expect(repo.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-283: a case whose input lacks a templated field is an error, and no model is called', async () => {
    const repo = fakeRepo([run({ prompt: 'Classify: {{trigger.body.missing}}' })]);
    const { p, seen } = provider(() => reply('{"category":"bug"}'));
    await createEvalRunner(deps(repo, p)).pass();
    expect(seen).toHaveLength(0);
    expect(repo.recorded.map((r) => [r.outcome, r.errorCode, r.costMicros])).toEqual([
      ['error', 'template_unresolved', 0n],
      ['error', 'template_unresolved', 0n],
    ]);
  });

  it('REQ-283: a model the provider config does not allow fails the run before any call', async () => {
    const repo = fakeRepo([run({ model: 'gpt-huge' })]);
    const { p, seen } = provider(() => reply('{}'));
    await createEvalRunner(deps(repo, p)).pass();
    expect(seen).toHaveLength(0);
    expect(repo.recorded).toHaveLength(0);
    expect(repo.finished).toEqual([
      expect.objectContaining({ state: 'failed', code: 'eval_model_not_allowed' }),
    ]);
  });

  it('REQ-283: an allowlisted model is sent as the request model', async () => {
    const repo = fakeRepo([run({ model: 'mock-2' })]);
    const { p, seen } = provider(() => reply('{"category":"bug"}', 'mock-2'));
    await createEvalRunner(
      deps(repo, p, {
        ai: {
          model: 'mock-1',
          maxTokens: 256,
          timeoutMs: 5_000,
          allowed: new Set(['mock-1', 'mock-2']),
        },
      }),
    ).pass();
    expect(seen.map((r) => r.model)).toEqual(['mock-2', 'mock-2']);
  });

  it('REQ-283: a lost lease stops the run with nothing more stored and no finish', async () => {
    const repo = fakeRepo([run()]);
    const { p } = provider(() => {
      // The run was cancelled (or reclaimed) while the first case was with the model.
      repo.held = false;
      return reply('{"category":"billing"}');
    });
    await createEvalRunner(deps(repo, p)).pass();
    expect(repo.recorded).toHaveLength(0);
    expect(repo.finished).toHaveLength(0);
  });

  it('REQ-283: the heartbeat aborts the case in flight when the lease is gone', async () => {
    const repo = fakeRepo([run()]);
    let aborted = false;
    const p: AiProvider = {
      complete: (_req, signal) =>
        new Promise((_resolve, reject) => {
          repo.held = false;
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    };
    await createEvalRunner(deps(repo, p, { heartbeatMs: 10 })).pass();
    expect(aborted).toBe(true);
    expect(repo.recorded).toHaveLength(0);
    expect(repo.finished).toHaveLength(0);
  });

  it('REQ-283: shutdown hands the lease back without storing the case in flight', async () => {
    const repo = fakeRepo([run()]);
    const shutdown = new AbortController();
    const p: AiProvider = {
      complete: (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          shutdown.abort();
        }),
    };
    await createEvalRunner(deps(repo, p, { shutdown: shutdown.signal })).pass();
    expect(repo.recorded).toHaveLength(0);
    expect(repo.released).toEqual([run().id]);
    expect(repo.finished).toHaveLength(0);
    // Stopped: no further claims.
    expect(await createEvalRunner(deps(repo, p, { shutdown: shutdown.signal })).pass()).toBe(0);
  });

  it('REQ-283: a provider that throws a non-upstream error gives an error case, not a stuck run', async () => {
    const repo = fakeRepo([run()]);
    const p: AiProvider = { complete: () => Promise.reject(new TypeError('boom')) };
    await createEvalRunner(deps(repo, p)).pass();
    expect(repo.recorded.map((r) => r.errorCode)).toEqual([
      'eval_case_crashed',
      'eval_case_crashed',
    ]);
    expect(repo.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-283: cost rounds each call up to the micro-dollar and prefers the provider charge', async () => {
    const one = run().cases[0] ?? fail();
    const repo = fakeRepo([run({ cases: [one, { ...one, id: 'charged' }] })], {
      // 100 prompt tokens at 3 micros/M is 0.0003 micros: rounds up to 1.
      'mock-1': { inputPerMillionMicros: 3n, outputPerMillionMicros: 0n },
    });
    let n = 0;
    const { p } = provider(() => {
      n += 1;
      const r = reply('{"category":"billing"}');
      return n === 1 ? r : { ...r, meta: { 'x-prism-cost-usd': '0.000250' } };
    });
    await createEvalRunner(deps(repo, p)).pass();
    expect(repo.recorded.map((r) => r.costMicros)).toEqual([1n, 250n]);
  });

  it('REQ-283: an answer too large to store is an error case, so the run still finishes', async () => {
    const repo = fakeRepo([run({ cases: [run().cases[0] ?? fail()] })]);
    const { p } = provider(() =>
      reply(JSON.stringify({ category: 'billing', pad: 'x'.repeat(70_000) })),
    );
    await createEvalRunner(deps(repo, p)).pass();
    expect(repo.recorded[0]).toMatchObject({
      outcome: 'error',
      errorCode: 'eval_output_unstorable',
      output: null,
    });
    expect(repo.finished).toEqual([{ state: 'succeeded' }]);
  });

  it('REQ-500: schedules fire on their own call, and a pass only claims', async () => {
    const repo = fakeRepo([]);
    const { p } = provider(() => reply('{}'));
    const schedules = { max: 10, activeLimit: 3, nextAfter: () => null };
    const runner = createEvalRunner(deps(repo, p, { schedules }));
    await runner.pass();
    expect(repo.calls).toEqual(['claim']);
    expect(await runner.fireSchedules()).toBe(0);
    expect(repo.calls).toEqual(['claim', 'fire']);
  });

  it('REQ-500: a fire that fails throws, so the schedule loop backs off instead of polling flat', async () => {
    const repo = fakeRepo([]);
    repo.fireError = new Error('connection reset');
    const { p } = provider(() => reply('{}'));
    const schedules = { max: 10, activeLimit: 3, nextAfter: () => null };
    await expect(createEvalRunner(deps(repo, p, { schedules })).fireSchedules()).rejects.toThrow(
      'connection reset',
    );
  });

  it('REQ-500: the schedule loop backs off a failing pass up to 30 s, holds 30 s on the 4th and 5th failure, and polls again after one that works', async () => {
    vi.useFakeTimers();
    let fires: { stop: () => Promise<void> } | undefined;
    try {
      const repo = fakeRepo([]);
      const at: number[] = [];
      const warned: string[] = [];
      // Fires 1-5 and 7 fail as a whole (the database down); fires 6 and 8 go through.
      repo.fireDue = () => {
        at.push(Date.now());
        return [1, 2, 3, 4, 5, 7].includes(at.length)
          ? Promise.reject(new Error('connection reset'))
          : Promise.resolve({ fired: [], failed: [] });
      };
      const loopLog = pino({ level: 'warn' }, { write: (line: string) => warned.push(line) });
      const { p } = provider(() => reply('{}'));
      const schedules = { max: EVAL_FIRES_PER_PASS, activeLimit: 3, nextAfter: () => null };
      const runner = createEvalRunner(deps(repo, p, { schedules }));
      const start = Date.now();
      // Wired as composeWorker wires the eval schedule loop.
      fires = startWebhookLoop({
        pass: () => runner.fireSchedules(),
        batch: EVAL_FIRES_PER_PASS,
        pollMs: EVAL_SCHEDULE_POLL_MS,
        purgeEveryMs: Number.POSITIVE_INFINITY,
        log: loopLog,
        label: 'eval schedule',
      });
      await vi.advanceTimersByTimeAsync(140_000);
      // Waits after fires 1-5 are 10, 20, then 30, 30, 30 s (uncapped would be 40, 80, 160).
      expect(at.map((t) => t - start)).toEqual([
        5_000, 15_000, 35_000, 65_000, 95_000, 125_000, 130_000, 140_000,
      ]);
      expect(warned.filter((l) => l.includes('eval schedule pass failed'))).toHaveLength(6);
    } finally {
      // Stop the loop even when an assertion above fails, so no timer outlives the test.
      await fires?.stop();
      vi.useRealTimers();
    }
  });

  it('REQ-500: failed fires do not count, so a pass of failing schedules waits for the next poll', async () => {
    const repo = fakeRepo([]);
    repo.fireDue = () => {
      repo.calls.push('fire');
      return Promise.resolve({
        fired: [],
        failed: Array.from({ length: 10 }, (_, i) => ({
          workspaceId: 'ws_default',
          suiteName: `s${String(i)}`,
          error: new Error('broken row'),
        })),
      });
    };
    const { p } = provider(() => reply('{}'));
    const schedules = { max: 10, activeLimit: 3, nextAfter: () => null };
    expect(await createEvalRunner(deps(repo, p, { schedules })).fireSchedules()).toBe(0);
  });

  it('REQ-500: without schedules, or after shutdown, nothing fires', async () => {
    const repo = fakeRepo([]);
    const { p } = provider(() => reply('{}'));
    expect(await createEvalRunner(deps(repo, p)).fireSchedules()).toBe(0);
    const stop = new AbortController();
    stop.abort();
    const schedules = { max: 10, activeLimit: 3, nextAfter: () => null };
    await createEvalRunner(deps(repo, p, { schedules, shutdown: stop.signal })).fireSchedules();
    expect(repo.calls).toEqual([]);
  });

  it('REQ-283: nothing due is a pass that claimed nothing', async () => {
    const { p } = provider(() => reply('{}'));
    expect(await createEvalRunner(deps(fakeRepo([]), p)).pass()).toBe(0);
  });

  it('REQ-780: multi mode asks the claim to pass over suspended orgs; single mode asks as before', async () => {
    const { p } = provider(() => reply('{}'));
    const asked: unknown[] = [];
    const repo: EvalWorkRepository = {
      ...fakeRepo([]),
      claim: (_owner, _lease, options) => {
        asked.push(options);
        return Promise.resolve(null);
      },
    };
    await createEvalRunner(deps(repo, p, { skipSuspendedOrgs: true })).pass();
    await createEvalRunner(deps(repo, p)).pass();
    expect(asked).toEqual([{ routes: false, skipSuspendedOrgs: true }, { routes: false }]);
  });
});

describe('scoreCase', () => {
  it('REQ-283: matches each expected field exactly and ignores the rest of the answer', () => {
    expect(scoreCase({ a: 'x', n: 1 }, { a: 'x', n: 1, extra: true })).toMatchObject({
      outcome: 'pass',
      mismatched: [],
    });
    expect(scoreCase({ n: 1, flag: null }, { n: '1' }).mismatched).toEqual(['n', 'flag']);
    expect(scoreCase({ a: 'x' }, ['x']).mismatched).toEqual(['a']);
    // An inherited key is not an answer.
    expect(scoreCase({ constructor: 'x' }, {}).mismatched).toEqual(['constructor']);
  });
});

describe('modelRefusal', () => {
  it('REQ-283: allows AI_MODEL and the node-model allowlist only', () => {
    expect(modelRefusal('m', { model: 'm', allowed: null })).toBeNull();
    expect(modelRefusal('n', { model: 'm', allowed: new Set(['m', 'n']) })).toBeNull();
    expect(modelRefusal('n', { model: 'm', allowed: null })).toMatch(/doesn't allow/);
  });
});

function fail(): never {
  throw new Error('fixture has no case');
}

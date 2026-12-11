// REQ-641: run on a dedicated, running core compose stack from the repository root.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  api,
  composeAsync as compose,
  dockerAsync as docker,
  DOCKER_TIMEOUT_MS,
  execAsync,
  lit,
  sqlAsync as sql,
} from './drill-helpers.mjs';
import {
  activeComposeFiles,
  composeFlags,
  killExpectation,
  ledgerHash,
  remainingMs,
  scaleSchedule,
  withOverride,
} from './scale-drill-plan.mjs';

// The workspace already installs Zod for @relay/contract.
const { z } = createRequire(new URL('../packages/contract/package.json', import.meta.url))('zod');

const WORLD = process.env.MOCK_WORLD_URL ?? 'http://localhost:9210';
const WORKFLOW = 'wf_expense_approval';
const LATENCY_MS = 3_000;
const DRAIN_MS = 500;
const DISPATCH_WAIT_MS = 30_000;
// Aborted by SIGINT/SIGTERM so the drill unwinds through the same cleanup as any other failure.
const cancel = new AbortController();
// Passed to every call the drill makes, so a signal also kills an HTTP, docker or psql call in flight.
const live = { signal: cancel.signal };
const cancelled = () => {
  if (cancel.signal.aborted) throw new Error(`cancelled by ${String(cancel.signal.reason)}`);
};
async function pause(ms) {
  try {
    await sleep(ms, undefined, { signal: cancel.signal });
  } catch (error) {
    cancelled();
    throw error;
  }
}
const runId = z.string().regex(/^run_[0-9a-f-]+$/);
const ledger = z.object({
  entries: z.array(
    z.object({
      action: z.string(),
      payload: z.json(),
      idempotency_key: z.string().nullable(),
      replayed: z.boolean(),
      status: z.number().int(),
    }),
  ),
});
const worldConfig = z.object({
  mode: z.string(),
  fail_rate: z.number(),
  latency_ms: z.number(),
});
const jobRows = z.array(
  z.object({
    run_id: runId,
    status: z.string(),
    state: z.string(),
    reclaim_count: z.number().int(),
    lease_owner: z.string().nullable(),
    dispatching: z.boolean(),
  }),
);
const containers = z.array(
  z.object({
    Id: z.string(),
    Config: z.object({
      Hostname: z.string(),
      Labels: z.object({ 'com.docker.compose.container-number': z.string().regex(/^\d+$/) }),
    }),
    State: z.object({ Running: z.boolean(), ExitCode: z.number().int() }),
  }),
);

function argumentsOf() {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string', default: '641' },
      runs: { type: 'string', default: '32' },
      'timeout-ms': { type: 'string', default: '420000' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return null;
  const integer = (min, max) =>
    z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
  return z
    .object({
      seed: integer(0, 0xffffffff),
      runs: integer(24, 100),
      'timeout-ms': integer(30_000, 900_000),
    })
    .parse(values);
}

function workload(seed, runs) {
  const samples = readFileSync('pack/data/sample_payloads.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const { body } = z
    .object({
      workflow: z.literal(WORKFLOW),
      body: z.object({
        employee_email: z.email(),
        amount_usd: z.number().positive().max(100),
        description: z.string(),
      }),
    })
    .parse(samples.find((sample) => sample.id === 'pay_102'));
  const seeds = z
    .object({
      workflows: z.array(z.object({ id: z.string(), trigger: z.unknown() })),
    })
    .parse(JSON.parse(readFileSync('pack/data/seed_workflows.json', 'utf8')));
  const { secret } = z
    .object({ type: z.literal('webhook'), secret: z.string().min(1) })
    .parse(seeds.workflows.find((definition) => definition.id === WORKFLOW)?.trigger);
  const inputs = Array.from({ length: runs }, (_, index) => ({
    ...body,
    description: `${body.description} (scale drill ${seed}/${index + 1})`,
  }));
  return { secret, inputs };
}

async function submit(inputs, secret) {
  const ids = [];
  for (const body of inputs) {
    cancelled();
    const response = await api(
      'POST',
      `/hooks/${WORKFLOW}`,
      body,
      { 'x-relay-secret': secret },
      undefined,
      live,
    );
    ids.push(z.object({ run_id: runId }).parse(response).run_id);
  }
  return ids;
}

async function world(path, body, { signal } = {}) {
  const response = await fetch(`${WORLD}/admin/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`mock world ${path} returned ${response.status}`);
  return response.json();
}

async function resetWorld() {
  await world('reset', {}, live);
  await world('config', { latency_ms: LATENCY_MS }, live);
}

function scale(count, files, options) {
  return compose(
    [
      ...composeFlags(files),
      'up',
      '-d',
      '--no-build',
      '--no-deps',
      '--wait',
      '--scale',
      `worker=${count}`,
      'worker',
    ],
    options,
  );
}

async function inspect(ids) {
  return containers.parse(JSON.parse(await docker(['inspect', ...ids], live)));
}

async function workers(count, files) {
  const ids = (await compose([...composeFlags(files), 'ps', '-q', 'worker'], live))
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length !== count)
    throw new Error(`expected ${count} running workers, found ${ids.length}`);
  return (await inspect(ids)).sort(
    (a, b) =>
      Number(a.Config.Labels['com.docker.compose.container-number']) -
      Number(b.Config.Labels['com.docker.compose.container-number']),
  );
}

async function jobs(ids, timeoutMs) {
  return jobRows.parse(
    JSON.parse(
      await sql(
        `SELECT coalesce(json_agg(q), '[]') FROM (
             SELECT j.run_id, j.state, j.lease_owner, r.status, r.reclaim_count,
                    EXISTS (SELECT 1 FROM steps s WHERE s.run_id = j.run_id
                            AND s.status = 'dispatching') AS dispatching
               FROM jobs j JOIN runs r ON r.id = j.run_id
              WHERE j.run_id IN (${ids.map(lit).join(',')})
           ) q`,
        { ...live, timeoutMs },
      ),
    ),
  );
}

// check gets the time left, so a slow subprocess can't run past the deadline.
async function waitFor(description, check, timeoutMs = DISPATCH_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  const timedOut = () => new Error(`timed out waiting for ${description}`);
  for (;;) {
    cancelled();
    const left = remainingMs(deadline, Date.now(), DOCKER_TIMEOUT_MS);
    if (left === 0) throw timedOut();
    let value;
    try {
      value = await check(left);
    } catch (error) {
      cancelled();
      // execFile marks a child it killed for running past its timeout.
      if (error?.killed && Date.now() >= deadline)
        throw new Error(timedOut().message, { cause: error });
      throw error;
    }
    // A result that arrives after the deadline is not accepted.
    if (Date.now() >= deadline) throw timedOut();
    if (value !== undefined) return value;
    await pause(150);
  }
}

function waitSucceeded(ids, timeoutMs) {
  return waitFor(
    `${ids.length} runs to succeed`,
    async (left) => {
      const rows = await jobs(ids, left);
      const failed = rows.find(({ status }) => status === 'failed' || status === 'cancelled');
      if (failed) throw new Error(`${failed.run_id} ended ${failed.status}`);
      if (rows.length === ids.length && rows.every(({ status }) => status === 'succeeded'))
        return rows;
      return undefined;
    },
    timeoutMs,
  );
}

function waitDispatching(ids, replicas) {
  return waitFor(
    `a dispatching lease on each of ${replicas.length} target worker(s)`,
    async (left) => {
      const leased = (await jobs(ids, left)).filter(
        ({ state, dispatching }) => state === 'leased' && dispatching,
      );
      const held = replicas.map(({ Config }) =>
        leased.find(({ lease_owner }) => lease_owner?.startsWith(`${Config.Hostname}:`)),
      );
      return held.every((job) => job !== undefined) ? held : undefined;
    },
  );
}

async function hashOf(ids) {
  const { entries } = ledger.parse(await world('ledger', undefined, live));
  const executed = entries.filter(
    ({ replayed, status }) => !replayed && status >= 200 && status < 300,
  );
  if (executed.length !== ids.length) {
    throw new Error(`expected ${ids.length} executed effects, found ${executed.length}`);
  }
  try {
    await execAsync('python3', ['pack/scripts/duplication_check.py', '--url', WORLD], {
      ...live,
      timeoutMs: 60_000,
    });
  } catch (error) {
    cancelled();
    throw new Error(
      `duplication_check exited ${error.code ?? error.signal}: ${error.stdout ?? ''}${error.stderr ?? ''}`,
      { cause: error },
    );
  }
  return ledgerHash(entries, ids);
}

async function compareRuns(options, files) {
  const { seed, runs, 'timeout-ms': timeoutMs } = options;
  const { killRuns, killIndex, drainIndex } = scaleSchedule(seed, runs);
  const { inputs, secret } = workload(seed, runs);

  await scale(1, files, live);
  await resetWorld();
  const baseline = await submit(inputs, secret);
  await waitSucceeded(baseline, timeoutMs);
  const expected = await hashOf(baseline);

  await resetWorld();
  const initial = await submit(inputs.slice(0, 3), secret);
  await waitDispatching(initial, await workers(1, files));
  await scale(3, files, live);

  const victim = (await workers(3, files))[killIndex];
  const killCandidates = await submit(inputs.slice(initial.length, killRuns), secret);
  const crashWave = [...initial, ...killCandidates];
  await waitDispatching(killCandidates, [victim]);
  await docker(['kill', '--signal', 'SIGKILL', victim.Id], live);
  // Read what the dead worker really held before any replacement can reclaim it.
  const atKill = killExpectation(await jobs(crashWave), victim.Config.Hostname);
  if (atKill.missedInjection)
    throw new Error(
      `missed injection: worker ${victim.Config.Hostname} held no lease when killed (not a reclaim regression)`,
    );
  const killed = new Set(atKill.reclaimed);
  await scale(10, files, live);
  const recovered = await waitSucceeded(crashWave, timeoutMs);
  for (const row of recovered) {
    const expectedReclaims = Number(killed.has(row.run_id));
    if (row.reclaim_count !== expectedReclaims)
      throw new Error(
        `${row.run_id} had ${row.reclaim_count} reclaims, expected ${expectedReclaims}`,
      );
  }

  // The crash wave has settled, so any reclaim in this wave belongs to the drain experiment.
  const drainWave = await submit(inputs.slice(killRuns), secret);
  const ten = await workers(10, files);
  const held = await waitDispatching(drainWave, ten);
  // Compose stop targets the entire service. Stop one seeded replica with the same SIGTERM
  // and grace period first, then use Compose to drain the rest together.
  await docker(['stop', '--time', '40', ten[drainIndex].Id], live);
  await compose([...composeFlags(files), 'stop', 'worker'], live);
  if (
    (await inspect(ten.map(({ Id }) => Id))).some(
      ({ State }) => State.Running || State.ExitCode !== 0,
    )
  )
    throw new Error('a drained worker did not exit cleanly');

  const released = await jobs(drainWave);
  if (released.some(({ state }) => state === 'leased'))
    throw new Error('a drained worker left a lease held after stopping');
  const heldIds = new Set(held.map(({ run_id }) => run_id));
  const handedBack = released.filter(
    ({ run_id, state }) => heldIds.has(run_id) && state === 'ready',
  );
  if (handedBack.length === 0) throw new Error('no observed lease was returned to the ready queue');

  // Let the mock finish handling any HTTP requests whose callers were aborted by the drain.
  await pause(LATENCY_MS);
  await scale(1, files, live);
  const drained = await waitSucceeded(drainWave, timeoutMs);
  if (drained.some(({ reclaim_count }) => reclaim_count !== 0))
    throw new Error('a run in the drain wave was reclaimed');
  const actual = await hashOf([...crashWave, ...drainWave]);
  if (expected !== actual)
    throw new Error(`ledger hash mismatch: one=${expected}, scaled=${actual}`);
  return `seed=${seed} runs=${runs} per pass workers=1→3→10→1 hash=${actual} duplicates=0 kill_reclaims=${killed.size} drain_reclaims=0 handed_back=${handedBack.length}`;
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

async function run(options) {
  if (!process.env.RELAY_DEMO_TOKEN) throw new Error('set RELAY_DEMO_TOKEN');
  const config = worldConfig.parse(await world('config', undefined, live));
  const temp = mkdtempSync(join(tmpdir(), 'relay-scale-drill-'));
  const overlay = join(temp, 'compose.yaml');
  // Never edit compose.yaml: the override is appended to whatever file list is already active.
  const active = activeComposeFiles(process.env, existsSync);
  const files = withOverride(active, overlay);
  const errors = [];
  let summary;
  const handlers = ['SIGINT', 'SIGTERM'].map((name) => [
    name,
    () => {
      if (!cancel.signal.aborted) cancel.abort(name);
    },
  ]);
  for (const [name, handler] of handlers) process.on(name, handler);
  try {
    // A drain shorter than the mock call exercises release at the deadline over a real SIGTERM.
    writeFileSync(
      overlay,
      `services:\n  worker:\n    environment:\n      WORKER_DRAIN_MS: "${DRAIN_MS}"\n`,
    );
    summary = await compareRuns(options, files);
  } catch (error) {
    // Once cancelled, whatever the abort broke is reported as the cancellation itself.
    errors.push(
      cancel.signal.aborted ? `cancelled by ${String(cancel.signal.reason)}` : errorText(error),
    );
  }
  // Cleanup takes no signal: a second Ctrl-C must not cut the restore short.
  const label = cancel.signal.aborted ? `cleanup after ${String(cancel.signal.reason)}` : 'cleanup';
  for (const cleanup of [
    () => scale(1, active),
    () => world('config', config),
    () => rmSync(temp, { recursive: true }),
  ]) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(`${label}: ${errorText(error)}`);
    }
  }
  for (const [name, handler] of handlers) process.off(name, handler);
  if (errors.length > 0) throw new Error(errors.join(' | '));
  return summary;
}

try {
  const options = argumentsOf();
  if (options === null) {
    console.log('Usage: pnpm drill:scale [--seed 641] [--runs 32] [--timeout-ms 420000]');
  } else {
    console.log(`PASS REQ-641 ${await run(options)}`);
  }
} catch (error) {
  console.error(`FAIL REQ-641 ${errorText(error).replace(/\s+/g, ' ').trim()}`);
  process.exitCode = 1;
}

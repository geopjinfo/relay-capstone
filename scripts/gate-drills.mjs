// Live drills for `pnpm gate:graded` (REQ-200) against a running core compose stack: a
// docker kill -9 of the worker during wf_slow_fulfillment's delay, then two workers over 20
// runs. Prints one summary line per drill with the duplication count; exits 1 on any failure.
// Usage: node scripts/gate-drills.mjs   (needs RELAY_DEMO_TOKEN and `docker compose up` done)
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { request } from 'node:http';

const API = process.env.RELAY_API_URL ?? 'http://localhost:8080';
const WORLD = process.env.MOCK_WORLD_URL ?? 'http://localhost:9210';
const TOKEN = process.env.RELAY_DEMO_TOKEN;
if (!TOKEN) throw new Error('set RELAY_DEMO_TOKEN');

const seeds = JSON.parse(readFileSync('pack/data/seed_workflows.json', 'utf8')).workflows;
const expenseSecret = seeds.find((w) => w.id === 'wf_expense_approval').trigger.secret;
const FULFIL = { order_id: 'ord_2003', customer_email: 'lena@example.com' };

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const compose = (...args) =>
  execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Above `up --wait` on a cold start, so a wedged container fails the drill instead of hanging.
    timeout: 180_000,
  });
const sql = (query) =>
  compose('exec', '-T', 'postgres', 'psql', '-U', 'relay', '-d', 'relay', '-tAc', query).trim();
// Ids come from the api as run_<uuid>; checked so they can go into SQL as literals.
const lit = (id) => {
  if (!/^run_[0-9a-f-]+$/.test(id)) throw new Error(`unexpected run id ${id}`);
  return `'${id}'`;
};

// node:http with no agent, so each call gets its own socket: fetch's pooled keep-alive socket
// can be closed by the api while compose rescales, and a retried POST would start a second run.
function api(method, path, body, headers = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      `${API}${path}`,
      {
        method,
        agent: false,
        timeout: 10_000,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
          ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 299)
            reject(new Error(`${method} ${path} -> ${status} ${text}`));
          else {
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(
                new Error(`${method} ${path} -> ${status} with a body that isn't JSON`, {
                  cause: err,
                }),
              );
            }
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}
const runIdOf = (body) => body.run_id ?? body.id ?? body.run?.id;
const fulfil = async (input) =>
  runIdOf(await api('POST', '/workflows/wf_slow_fulfillment/trigger', { input }));
const expense = async (body) =>
  runIdOf(
    await api('POST', '/hooks/wf_expense_approval', body, { 'x-relay-secret': expenseSecret }),
  );

async function waitFor(what, check, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}
const runStatus = async (id) => (await api('GET', `/runs/${id}`)).status;
const waitSucceeded = (ids, timeoutMs) =>
  waitFor(
    `${ids.length} run(s) to succeed`,
    async () => {
      const statuses = await Promise.all(ids.map(runStatus));
      const bad = statuses.find((s) => s === 'failed' || s === 'cancelled');
      if (bad) throw new Error(`a run ended ${bad}`);
      return statuses.every((s) => s === 'succeeded');
    },
    timeoutMs,
  );

async function resetWorld() {
  const res = await fetch(`${WORLD}/admin/reset`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`mock world reset -> ${res.status}`);
}
function duplicationCheck() {
  const r = spawnSync('python3', ['pack/scripts/duplication_check.py', '--url', WORLD], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = `${r.stdout}${r.stderr}`;
  const executed = Number(/executed: (\d+)/.exec(out)?.[1] ?? NaN);
  const replayed = Number(/replays absorbed: (\d+)/.exec(out)?.[1] ?? NaN);
  return { code: r.status, out, executed, replayed };
}
// Each run's rows must be exactly 1..n: a skipped step_seq means a lost checkpoint. A step run
// twice would get the next step_seq instead, which the duplication check catches.
const stepGaps = (ids) =>
  Number(
    sql(`SELECT count(*) FROM (SELECT run_id FROM steps WHERE run_id IN (${ids.map(lit).join(',')})
          GROUP BY run_id HAVING max(step_seq) <> count(*)) g`),
  );

const results = [];
async function drill(name, fn) {
  // A failed drill can leave the stack broken (a worker down, a half-scaled service), so later
  // drills would report on that, not on Relay: skip them, as gate-graded.sh skips its steps.
  if (results.some((r) => r.startsWith('FAIL'))) {
    results.push(`skip  ${name}`);
    return;
  }
  try {
    const line = await fn();
    results.push(`pass  ${name}: ${line}`);
  } catch (err) {
    results.push(
      `FAIL  ${name}: ${err instanceof Error ? `${err.message}${err.cause ? ` (${String(err.cause)})` : ''}` : String(err)}`,
    );
  }
}

await drill('kill -9 during pack_delay', async () => {
  await resetWorld();
  const id = await fulfil(FULFIL);
  const delayRow = () =>
    sql(`SELECT status || '|' || coalesce(resume_at::text, '') FROM steps
          WHERE run_id = ${lit(id)} AND node_id = 'pack_delay'`);
  await waitFor('pack_delay waiting', async () => delayRow().startsWith('waiting|'), 30_000);
  const resumeBefore = delayRow().split('|')[1];
  compose('kill', '-s', 'SIGKILL', 'worker');
  await sleep(3_000);
  compose('start', 'worker');
  await waitSucceeded([id], 60_000);
  const resumeAfter = sql(`SELECT resume_at::text FROM steps
                            WHERE run_id = ${lit(id)} AND node_id = 'pack_delay'`);
  if (resumeAfter !== resumeBefore)
    throw new Error(`resume_at moved: ${resumeBefore} -> ${resumeAfter}`);
  const check = duplicationCheck();
  if (check.code !== 0 || check.executed !== 3) throw new Error(check.out);
  return `succeeded, resume_at unchanged, executed ${check.executed}, replays ${check.replayed}, duplicates 0`;
});

await drill('two workers, 20 runs', async () => {
  await resetWorld();
  compose('up', '-d', '--no-build', '--wait', '--scale', 'worker=2', 'worker');
  try {
    const ids = [];
    for (const order of ['ord_2001', 'ord_2002', 'ord_2003'])
      ids.push(await fulfil({ ...FULFIL, order_id: order }));
    for (let i = 1; i <= 17; i += 1)
      ids.push(
        await expense({
          employee_email: `gate${i}@example.com`,
          amount_usd: 40,
          description: `Gate lunch ${i}`,
        }),
      );
    await waitSucceeded(ids, 120_000);
    const gaps = stepGaps(ids);
    const reclaims = Number(
      sql(
        `SELECT coalesce(sum(reclaim_count), 0) FROM runs WHERE id IN (${ids.map(lit).join(',')})`,
      ),
    );
    // Both containers claimed one of this drill's runs, so two workers shared the queue; claims
    // from earlier steps of the gate don't count.
    const mine = new Set(ids);
    const claimers = new Set(
      compose('logs', '--no-color', 'worker')
        .split('\n')
        .filter(
          (l) => l.includes('run claimed') && mine.has(/"run_id":"([^"]+)"/.exec(l)?.[1] ?? ''),
        )
        .map((l) => l.split('|')[0].trim()),
    );
    if (claimers.size < 2) throw new Error(`only ${claimers.size} worker claimed runs`);
    const check = duplicationCheck();
    if (gaps !== 0) throw new Error(`${gaps} run(s) with a step_seq gap`);
    if (check.code !== 0 || check.executed !== 26) throw new Error(check.out);
    return `20/20 succeeded, ${claimers.size} workers claimed, reclaims ${reclaims}, executed ${check.executed}, duplicates 0`;
  } finally {
    // A failed scale-back is logged, so it never hides the drill's own error.
    try {
      compose('up', '-d', '--no-build', '--wait', '--scale', 'worker=1', 'worker');
    } catch (err) {
      console.error(`scaling back to one worker failed: ${String(err)}`);
    }
  }
});

// REQ-233: schedules exist only when the api reads RELAY_SCHEDULES as on (production profile);
// graded forces it off, so this drill reports a skip there. When it runs, a minute cron is made
// three minutes overdue, the api is killed -9 once the catch-up run lands, and after a restart
// every occurrence is checked to have exactly one run, keyed by scheduled_for, with none lost.
const schedulesOn = async () =>
  (await api('GET', '/ops/flags')).flags.some((f) => f.name === 'RELAY_SCHEDULES' && f.value);
if (results.some((r) => r.startsWith('FAIL'))) results.push('skip  schedule occurrences');
else if (!(await schedulesOn().catch(() => false)))
  results.push('skip  schedule occurrences: RELAY_SCHEDULES is off under this profile');
else
  await drill('schedule occurrences, kill -9 of the api', async () => {
    await resetWorld();
    const id = `wf_gate_schedule_${Date.now()}`;
    if (!/^wf_gate_schedule_\d+$/.test(id)) throw new Error(`unexpected workflow id ${id}`);
    await api('POST', '/workflows', {
      id,
      name: 'Gate schedule drill',
      trigger: { type: 'schedule', cron: '* * * * *', timezone: 'UTC' },
      entry: 'tick',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'tick',
          type: 'notify',
          params: { channel: 'chat', to: '#gate', message: 'tick' },
          next: null,
        },
      ],
    });
    await api('POST', `/workflows/${id}/publish`);
    sql(`UPDATE schedules SET next_fire_at = date_trunc('minute', now()) - interval '3 minutes'
          WHERE workflow_id = '${id}'`);
    const runsOf = () => Number(sql(`SELECT count(*) FROM runs WHERE workflow_id = '${id}'`));
    await waitFor('the catch-up run', async () => runsOf() >= 1, 30_000);
    compose('kill', '-s', 'SIGKILL', 'api');
    compose('start', 'api');
    // The next minute's occurrence fires from the restarted api.
    await waitFor('a second occurrence', async () => runsOf() >= 2, 90_000);
    const twice = Number(
      sql(`SELECT count(*) FROM (SELECT scheduled_for FROM runs WHERE workflow_id = '${id}'
            GROUP BY scheduled_for HAVING count(*) > 1) d`),
    );
    if (twice !== 0) throw new Error(`${twice} occurrence(s) ran more than once`);
    // None lost either: from the first run after the catch-up on, the occurrences are
    // consecutive minutes, the restart included (it takes well under a minute).
    const gaps = Number(
      sql(`SELECT count(*) FROM (
             SELECT scheduled_for - lag(scheduled_for) OVER (ORDER BY scheduled_for) AS gap,
                    row_number() OVER (ORDER BY scheduled_for) AS n
               FROM runs WHERE workflow_id = '${id}') g
            WHERE n > 2 AND gap <> interval '1 minute'`),
    );
    if (gaps !== 0) throw new Error(`${gaps} occurrence(s) missing after the catch-up run`);
    const ids = sql(`SELECT id FROM runs WHERE workflow_id = '${id}'`).split('\n');
    await waitSucceeded(ids, 60_000);
    // Turn it off, so later steps of the gate see no more of its runs.
    await api('POST', `/workflows/${id}/schedule/pause`);
    const check = duplicationCheck();
    if (check.code !== 0) throw new Error(check.out);
    return `${ids.length} occurrences, one run each, executed ${check.executed}, duplicates 0`;
  });

console.log('\ngate drills');
for (const r of results) console.log(`  ${r}`);
// gate-graded.sh repeats these lines in its final summary.
if (process.env.RELAY_GATE_SUMMARY)
  appendFileSync(process.env.RELAY_GATE_SUMMARY, results.map((r) => `  ${r}\n`).join(''));
if (results.some((r) => r.startsWith('FAIL'))) process.exit(1);

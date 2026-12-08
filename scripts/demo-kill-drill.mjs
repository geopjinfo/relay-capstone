// REQ-490: a visitor's kill-and-resume, end to end on the demo overlay. Through the edge, as the
// Try page does: a new visitor starts wf_slow_fulfillment, presses Kill worker while a worker
// holds the run, and the run must still succeed with no side effect done twice in the mock
// world's ledger. Run from the repository root with the images built; `--up` starts the overlay
// under its own compose project and `--down` removes it afterwards.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { edgeUrl, pressOutcome, settled, verdict, waitAfter } from './demo-kill-drill-plan.mjs';

const PROJECT = 'relay-demo-drill';
const FILES = ['-f', 'compose.yaml', '-f', 'compose.demo.yaml'];
const WORKFLOW = 'wf_slow_fulfillment';
const RUN_LIMIT_MS = 240_000;
// /chaos/demo/stats serves ledger counts up to 5 s old; read again after longer than that.
const STATS_CACHE_MS = 6_000;

const { values: opt } = parseArgs({
  options: {
    edge: {
      type: 'string',
      default:
        process.env.RELAY_DEMO_EDGE_URL ??
        `http://127.0.0.1:${process.env.RELAY_DEMO_EDGE_PORT ?? '8088'}`,
    },
    kills: { type: 'string', default: '2' },
    up: { type: 'boolean', default: false },
    down: { type: 'boolean', default: false },
  },
});
const wanted = Number(opt.kills);
if (!Number.isInteger(wanted) || wanted < 1 || wanted > 5) {
  console.error('drill:demo-kill: --kills takes 1 to 5');
  process.exit(2);
}
const log = (...parts) => console.log(`drill:demo-kill: ${parts.join(' ')}`);

/** The overlay's secrets, made up for this stack only when the caller didn't set them. */
function demoEnv() {
  const token = () => randomBytes(32).toString('base64url');
  return {
    ...process.env,
    COMPOSE_PROJECT_NAME: PROJECT,
    RELAY_DEMO_TOKEN: process.env.RELAY_DEMO_TOKEN ?? token(),
    RELAY_CHAOS_TOKEN: process.env.RELAY_CHAOS_TOKEN ?? token(),
    CHAOS_GATE_TOKEN: process.env.CHAOS_GATE_TOKEN ?? token(),
    RELAY_DEMO_SECRETS_KEK:
      process.env.RELAY_DEMO_SECRETS_KEK ?? randomBytes(32).toString('base64'),
    RELAY_DEMO_GITHUB_TOKEN: process.env.RELAY_DEMO_GITHUB_TOKEN ?? token(),
  };
}

function overlay(env, ...args) {
  return execFileSync(
    'docker',
    ['compose', '-p', PROJECT, ...FILES, '--profile', 'demo', ...args],
    {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: 300_000,
    },
  );
}

/** One call through the edge; never throws on a status, so the drill can read refusals. */
function call(method, path, token, body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const url = edgeUrl(opt.edge, path);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(
      url,
      {
        method,
        agent: false,
        timeout: 15_000,
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json;
          try {
            json = text === '' ? null : JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            json,
            retryAfter: res.headers['retry-after'] ?? null,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}

async function must(method, path, token, body, ok = [200]) {
  const r = await call(method, path, token, body);
  if (!ok.includes(r.status))
    throw new Error(`${method} ${path} answered ${String(r.status)} ${JSON.stringify(r.json)}`);
  return r.json;
}

async function main() {
  const env = demoEnv();
  try {
    if (opt.up) {
      log('starting the demo overlay as', PROJECT);
      overlay(env, 'up', '-d', '--wait', '--no-build');
    }
    const visitor = await must('POST', '/demo/visitors', undefined, undefined, [201]);
    const token = visitor.token;
    // A reset of the seeded orders refuses shipments for a moment; wait it out.
    for (
      let i = 0;
      (await must('GET', '/chaos/demo/stats', token)).orders_resetting === true;
      i += 1
    ) {
      if (i > 30) throw new Error('the demo orders never finished resetting');
      await sleep(2_000);
    }
    const before = await must('GET', '/chaos/demo/stats', token);
    if (before.kill_available === false) throw new Error('this demo has no kill switch (no gate)');
    const started = await must(
      'POST',
      '/demo/runs',
      token,
      {
        workflow_id: WORKFLOW,
        input: { order_id: 'ord_2002', customer_email: 'drill@example.com' },
      },
      [202],
    );
    const runId = started.run_id;
    log('run', runId);
    const deadline = Date.now() + RUN_LIMIT_MS;
    let kills = 0;
    let run = null;
    for (;;) {
      if (Date.now() > deadline)
        throw new Error(`run ${runId} did not end within ${String(RUN_LIMIT_MS / 1000)} s`);
      run = await must('GET', `/demo/runs/${runId}`, token);
      if (['succeeded', 'failed', 'cancelled'].includes(run.status)) break;
      if (kills < wanted && run.status === 'running') {
        const press = await call('POST', `/chaos/demo/runs/${runId}/kill-worker`, token);
        const outcome = pressOutcome(press.status, press.json?.error?.code);
        if (outcome === 'fail')
          throw new Error(
            `Kill worker answered ${String(press.status)} ${JSON.stringify(press.json)}`,
          );
        if (outcome === 'killed') {
          kills += 1;
          log(`kill ${String(kills)} landed`);
        }
        await sleep(waitAfter(press.status, press.retryAfter) * 1_000);
        continue;
      }
      await sleep(1_000);
    }
    // A resend in the last step can land after a cached read; wait until two reads agree.
    let after = null;
    let steady = false;
    for (let i = 0; i <= 10 && !steady; i += 1) {
      await sleep(STATS_CACHE_MS);
      const next = await must('GET', '/chaos/demo/stats', token);
      steady = settled(after, next);
      after = next;
    }
    if (!steady) log('ledger counts were still changing after 11 reads');
    const result = verdict({
      status: run.status,
      kills,
      wanted,
      before,
      after,
      fresh: opt.up,
      steady,
    });
    console.log(
      JSON.stringify(
        { run_id: runId, status: run.status, kills, wanted, before, after, ...result },
        null,
        2,
      ),
    );
    if (!result.pass) {
      log('FAILED:', result.reasons.join('; '));
      process.exitCode = 1;
    } else log(`passed: ${String(kills)} kills, run succeeded, no duplicate side effects`);
  } finally {
    if (opt.down) overlay(env, 'down', '-v', '--remove-orphans');
  }
}

await main();

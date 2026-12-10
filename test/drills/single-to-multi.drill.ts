import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalList, Run, TriggerResponse, WORKSPACE_HEADER } from '@relay/contract';
import { createApiKeyRepository, createDb, createSessionRepository, createPool } from '@relay/db';
import { mintApiKey } from '../../apps/api/src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../apps/api/src/lib/session-token.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { spawnWorker, type WorkerProcess } from '../harness/worker-process.js';

// REQ-783 (D-2192), run by hand with `pnpm drill:single-to-multi`: the real api and worker
// entrypoints, as separate processes, on one database. A single-mode install gathers data, is
// restarted in multi mode exactly as RUNBOOK "Switch a single install to multi mode" says, and
// org_default carries on as tenant one; flipping back works while it is the only org, and once
// a second org exists the single-mode api refuses to start.

const API = '../../apps/api/src/main.ts';
const WORKER = '../../apps/worker/src/main.ts';
const STEP_MS = 60_000;
const GATE = 'wf_u2m_gate';
const CRON = 'wf_u2m_cron';

const gated = {
  id: GATE,
  name: 'Upgrade drill gate',
  trigger: { type: 'manual' },
  entry: 'gate',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'gate', type: 'approval', params: { message: 'Ship it?' }, next: 'pause' },
    { id: 'pause', type: 'delay', params: { seconds: 1 }, next: null },
  ],
};
// Far enough out that it never fires on its own while the drill runs; the drill makes it due.
const scheduled = {
  ...gated,
  id: CRON,
  name: 'Upgrade drill schedule',
  trigger: { type: 'schedule', cron: '0 0 1 1 *' },
  entry: 'pause',
  nodes: [{ id: 'pause', type: 'delay', params: { seconds: 1 }, next: null }],
};

let tdb: TestDatabase;
const password = randomBytes(12).toString('hex');
const logins = {
  relay_api: `relay_api_u2m_${randomBytes(4).toString('hex')}`,
  relay_worker: `relay_worker_u2m_${randomBytes(4).toString('hex')}`,
};
let keyAuth: Record<string, string> = {};
let sessionAuth: Record<string, string> = {};
let parkedRun = '';
const running: WorkerProcess[] = [];

function urlAs(login: string | null): string {
  if (login === null) return tdb.url;
  const u = new URL(tdb.url);
  u.username = login;
  u.password = password;
  return u.toString();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr === null || typeof addr === 'string') reject(new Error('no port'));
        else resolve(addr.port);
      });
    });
  });
}

type Mode = 'single' | 'multi';

/** What RUNBOOK "Switch a single install to multi mode" changes, and nothing else. */
function apiEnv(mode: Mode, port: number, metrics: number): Record<string, string> {
  return {
    NODE_ENV: 'production',
    RELAY_PROFILE: 'production',
    // info, so the drill sees our own process log that it listens on the port.
    LOG_LEVEL: 'info',
    RELAY_API_PORT: String(port),
    API_METRICS_PORT: String(metrics),
    RELAY_LOCAL_LOGIN: 'true',
    DATABASE_URL: urlAs(mode === 'multi' ? logins.relay_api : null),
    ...(mode === 'multi' ? { RELAY_TENANCY: 'multi' } : {}),
  };
}

function workerEnv(mode: Mode): Record<string, string> {
  return {
    NODE_ENV: 'production',
    RELAY_PROFILE: 'production',
    LOG_LEVEL: 'warn',
    WORKER_ID: `u2m-${mode}`,
    WORKER_POLL_MS: '100',
    WORKER_DRAIN_MS: '2000',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    DATABASE_URL: urlAs(mode === 'multi' ? logins.relay_worker : null),
    ...(mode === 'multi'
      ? {
          RELAY_TENANCY: 'multi',
          RELAY_EMAIL_TRANSPORT: 'smtp',
          RELAY_SMTP_URL: 'smtp://drill@127.0.0.1:2525',
          RELAY_EMAIL_CHANNEL_CREDENTIAL: 'drill-only',
          RELAY_EMAIL_FROM: 'relay@example.com',
        }
      : {}),
  };
}

interface Api {
  readonly proc: WorkerProcess;
  call(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<Response>;
}

function spawnApi(mode: Mode, port: number, metrics: number): WorkerProcess {
  const proc = spawnWorker(API, apiEnv(mode, port, metrics));
  running.push(proc);
  return proc;
}

/** Messages and stderr, so a refusal's wording can be read as the operator sees it. */
function outputOf(proc: WorkerProcess): string {
  return [
    ...proc.lines.map((l) => (typeof l['msg'] === 'string' ? l['msg'] : JSON.stringify(l))),
    ...proc.stderr,
  ].join('\n');
}

/**
 * Starts the api and waits until it is up. The port was only free a moment ago, so /health
 * alone could be another process: the start counts once our process has logged that it listens
 * on this port, /health answers and our process is still alive.
 */
async function started(mode: Mode): Promise<Api> {
  const port = await freePort();
  const proc = spawnApi(mode, port, await freePort());
  const base = `http://127.0.0.1:${String(port)}`;
  const listening = `listening at ${base}`;
  const exit: { code: number | null; done: boolean } = { code: null, done: false };
  void proc.ended().then((e) => {
    exit.code = e.code;
    exit.done = true;
  });
  // A call, so the check after the awaited /health reads the flag afresh.
  const alive = () => !exit.done;
  const deadline = Date.now() + STEP_MS;
  for (;;) {
    if (!alive()) {
      await proc.drained();
      throw new Error(`api exited ${String(exit.code)} in ${mode} mode:\n${outputOf(proc)}`);
    }
    const ours = proc.lines.some(
      (l) => typeof l['msg'] === 'string' && l['msg'].includes(listening),
    );
    const up =
      ours &&
      (await fetch(`${base}/health`).then(
        (r) => r.ok,
        () => false,
      ));
    if (up && alive()) break;
    if (Date.now() > deadline) throw new Error(`api did not start in ${mode} mode`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    proc,
    call: (method, path, headers, body) =>
      fetch(`${base}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  };
}

/** Starts the api expecting it to refuse: waits for the process to exit, never reads /health. */
async function refused(mode: Mode): Promise<{ exitCode: number | null; output: string }> {
  const proc = spawnApi(mode, await freePort(), await freePort());
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, STEP_MS);
  });
  const ended = await Promise.race([proc.ended(), timeout]);
  clearTimeout(timer);
  if (ended === 'timeout') throw new Error(`api kept running in ${mode} mode:\n${outputOf(proc)}`);
  await proc.drained();
  return { exitCode: ended.code, output: outputOf(proc) };
}

async function stopAll(): Promise<void> {
  await Promise.all(running.splice(0).map((p) => p.stop()));
}

async function runStatus(api: Api, runId: string): Promise<string> {
  const res = await api.call('GET', `/runs/${runId}`, keyAuth);
  expect(res.status).toBe(200);
  return Run.parse(await res.json()).status;
}

async function waitForRun(api: Api, runId: string, status: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let now = await runStatus(api, runId);
  while (now !== status) {
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${now}, not ${status}`);
    await new Promise((r) => setTimeout(r, 200));
    now = await runStatus(api, runId);
  }
}

async function trigger(api: Api): Promise<string> {
  const res = await api.call('POST', `/workflows/${GATE}/trigger`, keyAuth, { input: {} });
  expect(res.status, await res.clone().text()).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function approvalOf(api: Api, runId: string): Promise<string> {
  const res = await api.call('GET', '/approvals?status=pending', keyAuth);
  expect(res.status).toBe(200);
  const list = ApprovalList.parse(await res.json());
  const id = list.find((a) => a.run_id === runId)?.id;
  if (id === undefined) throw new Error(`no pending approval for ${runId}`);
  return id;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  for (const [group, login] of Object.entries(logins)) {
    await tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${group}`);
  }
  // A key and a signed-in user, made the way key:create and a login would leave them.
  const pool = createPool(
    {
      connectionString: tdb.url,
      max: 2,
      applicationName: 'relay-drill',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  try {
    const db = createDb(pool);
    const minted = mintApiKey('live');
    await createApiKeyRepository(db, { workspaceId: 'ws_default' }).create({
      id: 'key_u2m00001',
      name: 'upgrade drill',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: [
        'workflows:read',
        'workflows:write',
        'runs:read',
        'runs:write',
        'approvals:read',
        'approvals:decide',
      ],
      createdByUserId: null,
      expiresAt: null,
    });
    keyAuth = { authorization: `Bearer ${minted.key}` };
    const userId = `usr_${randomUUID()}`;
    await db
      .insertInto('users')
      .values({ id: userId, email: `${userId}@example.com` })
      .execute();
    await db
      .insertInto('workspace_memberships')
      .values({ workspace_id: 'ws_default', user_id: userId, role: 'admin' })
      .execute();
    const token = mintSessionToken();
    await createSessionRepository(db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: token.tokenSha256,
      userId,
      method: 'local',
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: null,
    });
    const [cookie] = sessionCookie(token.token, 3_600).split(';');
    sessionAuth = { cookie: cookie ?? '', 'x-relay-csrf': '1' };
  } finally {
    await pool.end();
  }
}, STEP_MS);

afterAll(async () => {
  try {
    await stopAll();
  } finally {
    for (const login of Object.values(logins)) {
      await tdb.pool.query(`DROP ROLE IF EXISTS ${login}`);
    }
    await tdb.drop();
  }
}, STEP_MS);

describe('REQ-783: single to multi upgrade drill', () => {
  it(
    'REQ-783: a single-mode install gathers workflows, a schedule, a waiting approval, a key and a session',
    async () => {
      const api = await started('single');
      running.push(spawnWorker(WORKER, workerEnv('single')));
      for (const def of [gated, scheduled]) {
        const made = await api.call('POST', '/workflows', keyAuth, def);
        expect(made.status, await made.clone().text()).toBe(201);
        const pub = await api.call('POST', `/workflows/${def.id}/publish`, keyAuth);
        expect(pub.status, await pub.clone().text()).toBe(200);
      }
      parkedRun = await trigger(api);
      await waitForRun(api, parkedRun, 'waiting_approval');
      expect((await api.call('GET', `/workflows/${CRON}/schedule`, keyAuth)).status).toBe(200);
      // Single mode never asks a session for its workspace.
      expect((await api.call('GET', '/workflows', sessionAuth)).status).toBe(200);
      await stopAll();
    },
    3 * STEP_MS,
  );

  it(
    'REQ-783: restarted in multi mode, org_default is tenant one and its data, keys and runs carry on',
    async () => {
      const api = await started('multi');
      running.push(spawnWorker(WORKER, workerEnv('multi')));
      // The old key still reads, and still sees both workflows.
      const list = await api.call('GET', '/workflows', keyAuth);
      expect(list.status).toBe(200);
      const listed = await list.text();
      expect(listed).toContain(GATE);
      expect(listed).toContain(CRON);
      // The approval left waiting in single mode is decided here and the run finishes.
      const decided = await api.call(
        'POST',
        `/approvals/${await approvalOf(api, parkedRun)}/approve`,
        keyAuth,
      );
      expect(decided.status, await decided.clone().text()).toBe(200);
      await waitForRun(api, parkedRun, 'succeeded');
      // A new run goes the whole way in multi mode too.
      const fresh = await trigger(api);
      await waitForRun(api, fresh, 'waiting_approval');
      expect(
        (await api.call('POST', `/approvals/${await approvalOf(api, fresh)}/approve`, keyAuth))
          .status,
      ).toBe(200);
      await waitForRun(api, fresh, 'succeeded');
      // The schedule made in single mode fires from multi mode's per-workspace loop.
      await tdb.pool.query(
        `UPDATE schedules SET next_fire_at = now() - interval '1 second' WHERE workflow_id = $1`,
        [CRON],
      );
      const deadline = Date.now() + 30_000;
      for (;;) {
        const { rows } = await tdb.pool.query<{ status: string }>(
          `SELECT status FROM runs WHERE workflow_id = $1 AND trigger_type = 'schedule'`,
          [CRON],
        );
        if (rows[0]?.status === 'succeeded') break;
        if (Date.now() > deadline) throw new Error(`schedule run is ${String(rows[0]?.status)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
      // A session now names its workspace on every request.
      const bare = await api.call('GET', '/workflows', sessionAuth);
      expect(bare.status).toBe(400);
      expect(await bare.text()).toContain(WORKSPACE_HEADER);
      const named = await api.call('GET', '/workflows', {
        ...sessionAuth,
        [WORKSPACE_HEADER]: 'ws_default',
      });
      expect(named.status).toBe(200);
      // Every row is still org_default's: one org, one workspace, nothing moved.
      const { rows } = await tdb.pool.query<{ orgs: number; places: string }>(
        `SELECT (SELECT count(*)::int FROM organizations) AS orgs,
                (SELECT string_agg(DISTINCT r.workspace_id || '/' || w.org_id, ',')
                   FROM runs r JOIN workspaces w ON w.id = r.workspace_id) AS places`,
      );
      expect(rows[0]).toEqual({ orgs: 1, places: 'ws_default/org_default' });
      await stopAll();
    },
    3 * STEP_MS,
  );

  it(
    'REQ-783: flipping back to single mode works while org_default is the only org',
    async () => {
      const api = await started('single');
      const res = await api.call('GET', `/runs/${parkedRun}`, keyAuth);
      expect(res.status).toBe(200);
      expect(Run.parse(await res.json()).status).toBe('succeeded');
      expect((await api.call('GET', '/workflows', sessionAuth)).status).toBe(200);
      await stopAll();
    },
    2 * STEP_MS,
  );

  it(
    'REQ-783: once a second org exists, single mode refuses to start and names the fix',
    async () => {
      await tdb.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_u2m_b', 'Second')`);
      await tdb.pool.query(
        `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_u2m_b', 'org_u2m_b', 'Second')`,
      );
      const refusal = await refused('single');
      expect(refusal.exitCode, refusal.output).toBe(1);
      expect(refusal.output).toContain('the database holds 2 orgs');
      expect(refusal.output).toContain('RELAY_TENANCY=multi');
      expect(refusal.output).toContain('RUNBOOK "Switch a single install to multi mode"');
      // Multi mode still starts on the same database.
      await started('multi');
      await stopAll();
    },
    2 * STEP_MS,
  );
});

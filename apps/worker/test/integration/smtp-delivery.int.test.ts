import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SmtpTransport } from '@relay/clients';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  loadCatalogs,
  retryPolicy,
  sendEmailExecutor,
  validateDefinition,
  type EmailTransport,
  type Lease,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-627: the SMTP transport against Mailpit, the compose profile's SMTP sink, and the
// kill-after-send drill: SMTP has no idempotency key, so a crash between the server accepting a
// message and the step's checkpoint sends it twice. The step key is the Message-ID, so the two
// copies are recognizable, and this test counts them instead of claiming there are none.
const run = promisify(execFile);
// A Mailpit the environment already runs (a CI service, a remote docker host): both set, and no
// container is started. Otherwise the test starts the pinned image with the local docker CLI.
// Each test empties the inbox first, so never point these at a Mailpit someone else uses.
const EXTERNAL_SMTP = process.env['RELAY_TEST_MAILPIT_SMTP'];
const EXTERNAL_API = process.env['RELAY_TEST_MAILPIT_API'];
if ((EXTERNAL_SMTP === undefined) !== (EXTERNAL_API === undefined)) {
  throw new Error('set both RELAY_TEST_MAILPIT_SMTP and RELAY_TEST_MAILPIT_API, or neither');
}
const IMAGE =
  process.env['RELAY_TEST_MAILPIT_IMAGE'] ??
  'axllent/mailpit:v1.33.1@sha256:aef2aacc11f075ec0fb6874275ee4a421e688e11a96ebb296134d1735c7761ce';
const FROM = 'Support <support@shop.test>';
const log = pino({ level: 'silent' });
const { pack, extension } = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);

let db: TestDatabase | undefined;
let pool: { end(): Promise<void> } | undefined;
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let container = '';
let smtpUrl = '';
let apiUrl = '';
let seq = 0;

interface MailpitMessage {
  readonly MessageID: string;
  readonly Subject: string;
  readonly To: readonly { readonly Address: string }[];
}

async function inbox(): Promise<readonly MailpitMessage[]> {
  const res = await fetch(`${apiUrl}/api/v1/messages`);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || !('messages' in body)) {
    throw new Error('mailpit answered without messages');
  }
  const messages: unknown = body.messages;
  if (!Array.isArray(messages)) throw new Error('mailpit messages is not a list');
  return messages.map((m: unknown) => {
    if (
      typeof m !== 'object' ||
      m === null ||
      !('MessageID' in m) ||
      !('Subject' in m) ||
      !('To' in m)
    ) {
      throw new Error('unexpected mailpit message');
    }
    return {
      MessageID: String(m.MessageID),
      Subject: String(m.Subject),
      To: Array.isArray(m.To)
        ? m.To.map((t: unknown) => ({
            Address: typeof t === 'object' && t !== null && 'Address' in t ? String(t.Address) : '',
          }))
        : [],
    };
  });
}

function transport(requireTls = false): SmtpTransport {
  return new SmtpTransport({ url: smtpUrl, requireTls, timeoutMs: 5_000 });
}

function testDb(): TestDatabase {
  if (db === undefined) throw new Error('the test database did not start');
  return db;
}

function service(mail: EmailTransport) {
  return createStepService({
    uow,
    catalog: pack,
    extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { send_email: sendEmailExecutor({ transport: mail, from: FROM }) },
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

async function trigger(): Promise<string> {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_smtp_${String(seq)}`,
    name: 'SMTP',
    trigger: { type: 'manual' },
    entry: 'mail',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'mail',
        type: 'send_email',
        params: { to: 'ana@example.com', subject: `Order ${String(seq)}`, text: 'On its way.' },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, pack, { extension });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  const runId = newRunId();
  await uow.transaction(async (r) => {
    await r.workflows.create(def);
    await r.workflows.publish(def.id, def);
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'manual',
      input: {},
      traceId: 'a'.repeat(32),
      traceParent: null,
      secretPins: {},
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function claim(runId: string): Promise<Lease> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

async function runStatus(runId: string): Promise<string | undefined> {
  const res = await testDb().pool.query<{ status: string }>(
    'SELECT status FROM runs WHERE id = $1',
    [runId],
  );
  return res.rows[0]?.status;
}

beforeAll(async () => {
  if (EXTERNAL_SMTP !== undefined && EXTERNAL_API !== undefined) {
    smtpUrl = EXTERNAL_SMTP;
    apiUrl = EXTERNAL_API;
  } else {
    const started = await run('docker', [
      'run',
      '-d',
      '--rm',
      '-p',
      '127.0.0.1::1025',
      '-p',
      '127.0.0.1::8025',
      IMAGE,
    ]).catch((err: unknown) => {
      throw new Error(
        'REQ-627 needs Mailpit: a local docker CLI, or RELAY_TEST_MAILPIT_SMTP and RELAY_TEST_MAILPIT_API',
        { cause: err },
      );
    });
    container = started.stdout.trim();
    const port = async (inner: number) =>
      (await run('docker', ['port', container, String(inner)])).stdout.trim().split('\n')[0] ?? '';
    smtpUrl = `smtp://${await port(1025)}`;
    apiUrl = `http://${await port(8025)}`;
  }
  for (let i = 0; ; i++) {
    const ready = await fetch(`${apiUrl}/readyz`).then(
      (r) => r.ok,
      () => false,
    );
    if (ready) break;
    if (i > 100) throw new Error('mailpit did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  db = await createTestDatabase();
  const p = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pool = p;
  uow = createUnitOfWork(createDb(p), createRepositories);
  leases = createLeaseService(
    uow,
    {
      owner: 'w-smtp',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: ['send_email_step'],
    },
    { log },
  );
}, 120_000);
beforeEach(async () => {
  await fetch(`${apiUrl}/api/v1/messages`, { method: 'DELETE' });
});
afterAll(async () => {
  // The container first: a beforeAll that failed half way still leaves nothing running.
  try {
    if (container !== '') await run('docker', ['rm', '-f', container]);
  } finally {
    await pool?.end();
    await db?.drop();
  }
});

describe('send_email over SMTP (REQ-627)', () => {
  it('REQ-627: a step delivers one message whose Message-ID is the step key', async () => {
    const runId = await trigger();
    await service(transport()).runHandler(await claim(runId), ctx());
    expect(await runStatus(runId)).toBe('succeeded');
    const messages = await inbox();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      MessageID: `${runId}.1@shop.test`,
      To: [{ Address: 'ana@example.com' }],
    });
    const step = await testDb().pool.query<{ output: unknown }>(
      'SELECT output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(step.rows[0]?.output).toEqual({
      delivered: true,
      message_id: `<${runId}.1@shop.test>`,
      transport: 'smtp',
    });
  });

  it('REQ-627: kill after the send, then reclaim: the message arrives twice with one Message-ID', async () => {
    const runId = await trigger();
    const real = transport();
    const dying: EmailTransport = {
      name: 'smtp',
      async send(message, options) {
        await real.send(message, options);
        throw new Error('worker killed after the server accepted the message');
      },
    };
    await expect(service(dying).runHandler(await claim(runId), ctx())).rejects.toThrow(
      'worker killed',
    );
    await testDb().pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    await service(transport()).runHandler(await claim(runId), ctx());
    expect(await runStatus(runId)).toBe('succeeded');
    const ids = (await inbox()).map((m) => m.MessageID);
    // The duplicate the drill records: SMTP can't promise zero, only a matching Message-ID.
    expect(ids).toEqual([`${runId}.1@shop.test`, `${runId}.1@shop.test`]);
  });

  it('REQ-627: with RELAY_SMTP_REQUIRE_TLS on, a server without STARTTLS gets nothing and the step fails for good', async () => {
    // Mailpit offers no TLS, so a send that requires it stops before MAIL FROM: no AUTH, no body.
    const runId = await trigger();
    await service(transport(true)).runHandler(await claim(runId), ctx());
    expect(await runStatus(runId)).toBe('failed');
    expect(await inbox()).toEqual([]);
    const step = await testDb().pool.query<{ status: string; error: unknown }>(
      'SELECT status, error FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(step.rows).toHaveLength(1);
    expect(step.rows[0]?.status).toBe('failed');
    expect(step.rows[0]?.error).toMatchObject({ code: 'upstream_http', status: 502 });
  });

  it('REQ-463: html and attachments arrive as an HTML part and named files with their bytes', async () => {
    const pdf = Buffer.from('%PDF-1.4 relay test\n', 'latin1');
    await transport().send(
      {
        from: FROM,
        to: 'ana@example.com',
        subject: 'Invoice',
        text: 'Your invoice is attached.',
        html: '<p>Your invoice is <b>attached</b>.</p>',
        attachments: [{ filename: 'invoice.pdf', content: new Uint8Array(pdf) }],
      },
      { idempotencyKey: 'run_rich:1', credential: null, signal: new AbortController().signal },
    );
    const field = (value: unknown, key: string): unknown =>
      typeof value === 'object' && value !== null && key in value
        ? Object.getOwnPropertyDescriptor(value, key)?.value
        : undefined;
    const list = field(await (await fetch(`${apiUrl}/api/v1/messages`)).json(), 'messages');
    const id = field(Array.isArray(list) ? list[0] : undefined, 'ID');
    expect(typeof id).toBe('string');
    const detail: unknown = await (await fetch(`${apiUrl}/api/v1/message/${String(id)}`)).json();
    expect(String(field(detail, 'HTML'))).toContain('<b>attached</b>');
    expect(String(field(detail, 'Text'))).toContain('Your invoice is attached.');
    expect(field(detail, 'Attachments')).toMatchObject([
      { FileName: 'invoice.pdf', ContentType: 'application/pdf', Size: pdf.length },
    ]);
  });
});

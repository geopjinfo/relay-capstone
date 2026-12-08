import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { z } from 'zod';
import { AiInsightDigestList } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { digestMonday } from '../../../src/services/ai-insight-digest-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-599 part three, D-1744: the weekly digest's summary is worded through the workspace's
// default route with its run key, and kept only when every figure in it is one of the facts.

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const KEK = randomBytes(32);
const ROUTE = 'weekly-writer';
const DAY_MS = 86_400_000;

interface Call {
  url: string;
  authorization: string | undefined;
  body: string;
}

let h: ApiHarness;
let server: Server;
let gatewayUrl = '';
const calls: Call[] = [];
let runKey = '';
const logLines: string[] = [];
let chat: (res: ServerResponse) => void = () => undefined;

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};
const completion = (content: string, finish = 'stop') => ({
  id: 'c1',
  object: 'chat.completion',
  model: 'some-model',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }],
  usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
});

const MONDAY = digestMonday(new Date(Date.now() - 60_000));
const day = (back: number) =>
  new Date(Date.parse(`${MONDAY}T00:00:00Z`) - back * DAY_MS).toISOString().slice(0, 10);
const FROM = day(7);
const TO = day(1);

async function member(role: 'admin'): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `wording-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

const setDefaultRoute = (route: string | null) =>
  // As the owner: the route API checks the route at the gateway, which isn't the point here.
  h.tdb.pool.query(
    `INSERT INTO workspace_settings (workspace_id, key, value, version, changed_by)
     VALUES ($1, 'ai_default_route', $2, 1, 'test')
     ON CONFLICT (workspace_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [DEFAULT_WORKSPACE_ID, JSON.stringify({ route })],
  );

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls.push({
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });
      if (req.url?.endsWith('/run-key') === true) {
        runKey = `prk_${randomBytes(32).toString('base64url')}`;
        send(res, 200, { keyId: `run:${DEFAULT_WORKSPACE_ID}`, key: runKey });
      } else if (req.url === '/v1/chat/completions') chat(res);
      else send(res, 404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
  gatewayUrl = `http://127.0.0.1:${String(addr.port)}`;
  h = await startApi({
    logger: pino({ level: 'info' }, { write: (line: string) => logLines.push(line) }),
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: KEK.toString('base64'),
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: gatewayUrl,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
      RELAY_COST_LEDGER: 'true',
      RELAY_AI_INSIGHTS: 'true',
      RELAY_AI_INSIGHTS_WORDING: 'true',
    },
  });
  const minted = await h.app.inject({
    method: 'POST',
    url: '/ai/run-key',
    headers: await member('admin'),
  });
  expect(minted.statusCode, minted.body).toBe(200);
  // $12.34 last week on wf_pay against $10.00 the week before.
  await h.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ('ws_default', 'wf_pay', 'run_1', 1, 1, 1, 'n', 'small', 'small', 10, 1, 12340000,
             'provider', $1::date + interval '12 hours'),
            ('ws_default', 'wf_pay', 'run_0', 1, 1, 1, 'n', 'small', 'small', 10, 1, 10000000,
             'provider', $2::date + interval '12 hours')`,
    [day(3), day(10)],
  );
});
afterAll(async () => {
  await h.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});
beforeEach(async () => {
  // The api never deletes a digest, so each case clears last week's row itself.
  await h.tdb.pool.query(`DELETE FROM ai_insight_digests`);
  calls.length = 0;
  logLines.length = 0;
  await setDefaultRoute(ROUTE);
});

const job = () => {
  if (h.insightDigests === undefined) throw new Error('the digest job is not wired');
  return h.insightDigests;
};
const chatCalls = () => calls.filter((c) => c.url === '/v1/chat/completions');

const ChatBody = z.object({
  model: z.string(),
  temperature: z.number(),
  messages: z.array(z.object({ content: z.string() })),
});

const keptTemplate = (): string[] =>
  logLines
    .filter((l) => l.includes('kept its template summary'))
    .map((l) => z.object({ reason: z.string() }).parse(JSON.parse(l)).reason);

const GOOD = `AI spend from ${FROM} to ${TO} was $12.34, up 23% from $10.00 the week before, nearly all of it on wf_pay.`;

describe('worded weekly digest (REQ-599 part three)', () => {
  it('REQ-599: words the summary through the default route with the run key and keeps it when every figure checks out', async () => {
    chat = (res) => {
      send(res, 200, completion(GOOD));
    };
    const made = await job().sweep();
    expect(made?.insights.summary).toEqual({ text: GOOD, source: 'model', route: ROUTE });
    const [call] = chatCalls();
    expect(call?.authorization).toBe(`Bearer ${runKey}`);
    const body = ChatBody.parse(JSON.parse(call?.body ?? '{}'));
    expect(body.model).toBe(ROUTE);
    expect(body.temperature).toBe(0);
    // Formatted facts only: no raw micros, no links.
    expect(body.messages[1]?.content).toContain('"spend":"$12.34"');
    expect(JSON.stringify(body)).not.toContain('12340000');
    expect(JSON.stringify(body)).not.toContain('#/');
    const listed = AiInsightDigestList.parse(
      (await h.app.inject({ method: 'GET', url: '/ai/insights/digests', headers: AUTH })).json(),
    );
    expect(listed.digests[0]?.insights.summary.source).toBe('model');
    // The key never reaches the stored digest or the log of the job.
    const rows = await h.tdb.pool.query(`SELECT insights::text AS t FROM ai_insight_digests`);
    expect(JSON.stringify(rows.rows)).not.toContain(runKey);
  });

  it('REQ-599: keeps the template when a figure is not in the facts, the answer is cut off, or the gateway fails', async () => {
    const answers: ((res: ServerResponse) => void)[] = [
      (res) => {
        send(res, 200, completion(GOOD.replace('23%', '25%')));
      },
      (res) => {
        send(res, 200, completion(GOOD, 'length'));
      },
      (res) => {
        send(res, 502, { error: { message: 'upstream down' } });
      },
    ];
    for (const answer of answers) {
      await h.tdb.pool.query(`DELETE FROM ai_insight_digests`);
      chat = answer;
      const made = await job().sweep();
      expect(made?.insights.summary.source).toBe('template');
      expect(made?.insights.summary.text).toContain(`AI spend from ${FROM} to ${TO} was $12.34.`);
    }
    expect(chatCalls()).toHaveLength(3);
    expect(keptTemplate()).toEqual([
      'refused:unknown_figure',
      'refused:cut_off',
      'call_failed:upstream_http',
    ]);
    // Only the reason is logged: never the key, the model's text or the provider's answer.
    const log = logLines.join('\n');
    expect(log).not.toContain(runKey);
    expect(log).not.toContain('25%');
    expect(log).not.toContain('upstream down');
  });

  it('REQ-599: with no default route nothing is called and the template stays', async () => {
    await setDefaultRoute(null);
    chat = (res) => {
      send(res, 200, completion(GOOD));
    };
    const made = await job().sweep();
    expect(made?.insights.summary.source).toBe('template');
    expect(chatCalls()).toEqual([]);
  });

  it('REQ-599: the on-demand insights keep the template summary with wording on', async () => {
    chat = (res) => {
      send(res, 200, completion(GOOD));
    };
    const res = await h.app.inject({ method: 'GET', url: '/ai/insights', headers: AUTH });
    expect(res.statusCode, res.body).toBe(200);
    expect(
      z.object({ summary: z.object({ source: z.string() }) }).parse(res.json()).summary.source,
    ).toBe('template');
    expect(chatCalls()).toEqual([]);
  });

  it('REQ-599: with no run key nothing is called and the template stays', async () => {
    await h.tdb.pool.query(`DELETE FROM ai_run_keys`);
    chat = (res) => {
      send(res, 200, completion(GOOD));
    };
    const made = await job().sweep();
    expect(made?.insights.summary.source).toBe('template');
    expect(chatCalls()).toEqual([]);
    expect(keptTemplate()).toEqual(['no_run_key']);
  });
});

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalList, Run, TriggerResponse, Workflow } from '@relay/contract';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startTrustdeskStack,
  TRUSTDESK_STACK_TOKEN,
  type TrustdeskStack,
} from './support/trustdesk-stack.js';

// The TrustDesk triage workflow through Relay's api and worker, with the secrets store on, against
// TrustDesk in the same process (REQ-544). The model answers each AI step with what the test set,
// so every branch is reached on purpose and offline.

vi.setConfig({ testTimeout: 30_000 });

const WORKFLOW_ID = 'wf_trustdesk_triage';
const HOOK_SECRET = 'whsec_trustdesk_demo';
const DEFINITION = readFileSync(
  new URL('../../examples/support-triage/trustdesk-workflow.json', import.meta.url),
  'utf8',
);

let db: TestDatabase | undefined;
let stack: TrustdeskStack;
// Set once the stack is up, so a failed start doesn't hide its own error behind a cleanup one.
let stopStack = (): Promise<void> => Promise.resolve();
let publishWarnings: string[] = [];

const AUTH = { authorization: `Bearer ${TRUSTDESK_STACK_TOKEN}` };

async function relay(path: string, method = 'GET', body?: unknown): Promise<Response> {
  return fetch(`${stack.relayUrl}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function hook(ticketId: string): Promise<string> {
  const res = await fetch(`${stack.relayUrl}/hooks/${WORKFLOW_ID}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-secret': HOOK_SECRET },
    body: JSON.stringify({ ticket_id: ticketId }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(202);
  return TriggerResponse.parse(JSON.parse(text)).run_id;
}

async function settle(runId: string, until: readonly Run['status'][]): Promise<Run> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await relay(`/runs/${runId}`);
    const run = Run.parse(await res.json());
    if (until.includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function decide(runId: string, decision: 'approve' | 'reject'): Promise<void> {
  const list = ApprovalList.parse(await (await relay('/approvals?status=pending')).json());
  const approval = list.find((a) => a.run_id === runId);
  if (approval === undefined) throw new Error(`no pending approval for ${runId}`);
  const res = await relay(`/approvals/${approval.id}/${decision}`, 'POST', {});
  expect(res.status, await res.text()).toBe(200);
}

const nodesOf = (run: Run): string[] => run.steps.map((s) => s.node_id);

interface Row {
  readonly request_key: string;
  readonly ticket_id: string;
  readonly status?: string;
  readonly reason?: string;
  readonly note?: string | null;
  readonly sent_at?: Date | null;
}

/** What a run left in TrustDesk: every row its steps wrote carries `{run_id}:{step_seq}`. */
async function leftBy(runId: string, table: 'reply_drafts' | 'escalations'): Promise<Row[]> {
  const res = await stack.trustdeskPool.query<Row>(
    `SELECT * FROM trustdesk.${table} WHERE request_key LIKE $1 ORDER BY request_key`,
    [`${runId}:%`],
  );
  return res.rows;
}

const TRIAGE = {
  category: 'refund',
  priority: 'medium',
  escalate: false,
  confidence: 'high',
  reason: 'Damaged on arrival, inside the window.',
};

/** A chunk search retrieves for the ticket that covers damage on arrival, for a draft to cite. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const text = (v: unknown, key: string): string => {
  const x = isRecord(v) ? v[key] : undefined;
  if (typeof x !== 'string') throw new Error(`no string ${key} in ${JSON.stringify(v)}`);
  return x;
};

async function damageChunk(ticketId: string): Promise<string> {
  const res = await fetch(`${stack.trustdeskUrl}/kb/search?limit=5&ticket_id=${ticketId}`, {
    headers: AUTH,
  });
  const found: unknown = await res.json();
  const results: unknown[] =
    isRecord(found) && Array.isArray(found['results']) ? found['results'] : [];
  const hit = results.find((r) => text(r, 'text').includes('photo of the damage'));
  if (hit === undefined) throw new Error(`no retrieved chunk for ${ticketId} covers damage`);
  return text(hit, 'chunk_id');
}

beforeAll(async () => {
  db = await createTestDatabase();
  // No step of this workflow reaches the mock world; the worker only needs a URL.
  stack = await startTrustdeskStack({ databaseUrl: db.url, mockWorldUrl: 'http://127.0.0.1:9' });
  stopStack = () => stack.stop();
  const put = await relay('/secrets/TRUSTDESK_TOKEN', 'PUT', {
    value: `Bearer ${TRUSTDESK_STACK_TOKEN}`,
  });
  expect(put.status, await put.text()).toBe(201);
  const created = await relay(
    '/workflows',
    'POST',
    JSON.parse(DEFINITION.replaceAll('http://trustdesk:8095', stack.trustdeskUrl)),
  );
  expect(created.status, await created.clone().text()).toBe(201);
  const published = await relay(`/workflows/${WORKFLOW_ID}/publish`, 'POST');
  const body = await published.text();
  expect(published.status, body).toBe(200);
  publishWarnings = (Workflow.parse(JSON.parse(body)).warnings ?? []).map((w) => w.code);
}, 120_000);
afterAll(async () => {
  await stopStack();
  await db?.drop();
});
beforeEach(() => {
  stack.model.reset();
});

describe('TrustDesk triage workflow', () => {
  it('REQ-548: the authenticated console trigger starts this webhook workflow with a ticket ID', async () => {
    const chunk = await damageChunk('tkt_9001');
    stack.model.answer('triage', TRIAGE);
    stack.model.answer('draft', {
      reply: 'Please send a photo of the damage.',
      citations: [chunk],
    });
    const started = await relay(`/workflows/${WORKFLOW_ID}/trigger`, 'POST', {
      input: { ticket_id: 'tkt_9001' },
    });
    expect(started.status, await started.clone().text()).toBe(202);
    const { run_id: id } = TriggerResponse.parse(await started.json());
    const run = await settle(id, ['waiting_approval', 'failed']);
    expect(run.status).toBe('waiting_approval');
    expect(run.steps.find((step) => step.node_id === 'draft')?.output).toMatchObject({
      reply: 'Please send a photo of the damage.',
      citations: [chunk],
    });
    expect(run.steps.find((step) => step.node_id === 'check')?.output).toMatchObject({
      body: { pass: true, issues: [] },
    });
    const approvalId = run.steps.find((step) => step.node_id === 'approve_reply')?.approval_id;
    expect(approvalId).toBeTruthy();
    const approval = await relay(`/approvals/${String(approvalId)}`);
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ run_id: id, status: 'pending' });
    await decide(id, 'reject');
    expect((await settle(id, ['cancelled'])).status).toBe('cancelled');
  });

  it('REQ-544: publishes with every TrustDesk call authorized by a secret reference, never a literal', () => {
    expect(publishWarnings).not.toContain('invalid_secret_ref');
    const def: unknown = JSON.parse(DEFINITION);
    const nodes = isRecord(def) && Array.isArray(def['nodes']) ? def['nodes'] : [];
    const calls = nodes.filter((n) => isRecord(n) && n['type'] === 'http_request');
    expect(calls).toHaveLength(9);
    for (const n of calls) {
      const params = isRecord(n) ? n['params'] : undefined;
      const headers = isRecord(params) ? params['headers'] : undefined;
      expect(isRecord(headers) ? headers : {}, JSON.stringify(n)).toEqual({
        authorization: { $secret: 'TRUSTDESK_TOKEN' },
      });
    }
  });

  it('REQ-544: a confident, grounded draft is stored, parks for approval, and is sent once approved', async () => {
    const chunk = await damageChunk('tkt_9001');
    stack.model.answer('triage', TRIAGE);
    stack.model.answer('draft', {
      reply:
        'Sorry about the cracked grille. Please send a photo of the damage; a person approves the replacement before it ships.',
      citations: [chunk],
    });
    const runId = await hook('tkt_9001');
    const parked = await settle(runId, ['waiting_approval', 'failed']);
    expect(nodesOf(parked)).toEqual([
      'context',
      'window',
      'search',
      'triage',
      'route_escalate',
      'route_confidence',
      'draft',
      'check',
      'route_check',
      'store_draft',
      'approve_reply',
    ]);
    const [stored] = await leftBy(runId, 'reply_drafts');
    expect(stored).toMatchObject({ ticket_id: 'tkt_9001', status: 'pending', sent_at: null });
    const storeStep = parked.steps.find((st) => st.node_id === 'store_draft');
    expect(stored?.request_key).toBe(`${runId}:${String(storeStep?.step_seq)}`);
    expect(await leftBy(runId, 'escalations')).toEqual([]);
    const pending = ApprovalList.parse(await (await relay('/approvals?status=pending')).json());
    const message = pending.find((a) => a.run_id === runId)?.message ?? '';
    expect(message).toContain(chunk);
    expect(message).toContain('photo of the damage');

    await decide(runId, 'approve');
    const done = await settle(runId, ['succeeded', 'failed']);
    expect(done.status).toBe('succeeded');
    expect(nodesOf(done).at(-1)).toBe('send_reply');
    const [sent] = await leftBy(runId, 'reply_drafts');
    expect(sent).toMatchObject({ status: 'sent' });
    expect(sent?.sent_at).toBeInstanceOf(Date);
  });

  it('REQ-544: the model sees the masked ticket, never the raw email in its text', async () => {
    stack.model.answer('triage', { ...TRIAGE, category: 'account_security', escalate: true });
    const runId = await hook('tkt_9005');
    await settle(runId, ['succeeded', 'failed']);
    const [triage] = stack.model.prompts;
    expect(triage?.text).toContain('Change my login email to');
    expect(triage?.text).not.toContain('divya.work@example.net');
    expect(triage?.text).not.toContain('divya.nair@example.com');
  });

  it('REQ-544: a rejected reply ends the run cancelled and the draft is never sent', async () => {
    const chunk = await damageChunk('tkt_9001');
    stack.model.answer('triage', TRIAGE);
    stack.model.answer('draft', {
      reply: 'Please send a photo of the damage so we can start a refund review.',
      citations: [chunk],
    });
    const runId = await hook('tkt_9001');
    await settle(runId, ['waiting_approval', 'failed']);
    await decide(runId, 'reject');
    const run = await settle(runId, ['cancelled', 'succeeded', 'failed']);
    expect(run.status).toBe('cancelled');
    expect(nodesOf(run)).not.toContain('send_reply');
    expect(await leftBy(runId, 'reply_drafts')).toMatchObject([{ status: 'pending' }]);
  });

  it('REQ-544: when the model escalates, a person gets the ticket and no draft is written', async () => {
    stack.model.answer('triage', {
      ...TRIAGE,
      category: 'account_security',
      escalate: true,
      reason: 'Possible account takeover.',
    });
    const runId = await hook('tkt_9005');
    const run = await settle(runId, ['succeeded', 'failed']);
    expect(run.status).toBe('succeeded');
    expect(nodesOf(run).slice(-2)).toEqual(['route_escalate', 'escalate_model']);
    expect(await leftBy(runId, 'escalations')).toMatchObject([
      { ticket_id: 'tkt_9005', reason: 'model_escalated', note: 'Possible account takeover.' },
    ]);
    expect(stack.model.prompts.map((p) => p.step)).toEqual(['triage']);
    expect(await leftBy(runId, 'reply_drafts')).toEqual([]);
  });

  it('REQ-544: low confidence goes to a person before any draft', async () => {
    stack.model.answer('triage', { ...TRIAGE, category: 'general', confidence: 'low' });
    const runId = await hook('tkt_9006');
    const run = await settle(runId, ['succeeded', 'failed']);
    expect(run.status).toBe('succeeded');
    expect(nodesOf(run).at(-1)).toBe('escalate_low_confidence');
    expect(await leftBy(runId, 'escalations')).toMatchObject([{ reason: 'low_confidence' }]);
    expect(stack.model.prompts.map((p) => p.step)).toEqual(['triage']);
  });

  it('REQ-544: a draft that fails the check goes to a person with the issues, and is not stored', async () => {
    const chunk = await damageChunk('tkt_9001');
    stack.model.answer('triage', TRIAGE);
    stack.model.answer('draft', {
      reply: 'Please send a photo of the damage. You can return it within 60 days of delivery.',
      citations: [chunk],
    });
    const runId = await hook('tkt_9001');
    const run = await settle(runId, ['succeeded', 'failed']);
    expect(run.status).toBe('succeeded');
    expect(nodesOf(run).slice(-2)).toEqual(['route_check', 'escalate_check_failed']);
    const [esc] = await leftBy(runId, 'escalations');
    expect(esc?.reason).toBe('check_failed');
    expect(esc?.note).toContain('60 days');
    expect(await leftBy(runId, 'reply_drafts')).toEqual([]);
  });

  it('REQ-544: an AI step still invalid after its repair fails the run; nothing escalates by an edge', async () => {
    stack.model.answer('triage', 'Sure, this looks like a refund.');
    const runId = await hook('tkt_9001');
    const run = await settle(runId, ['succeeded', 'failed']);
    expect(run.status).toBe('failed');
    expect(nodesOf(run).at(-1)).toBe('triage');
    expect(stack.model.prompts).toHaveLength(2);
    expect(await leftBy(runId, 'escalations')).toEqual([]);
  });

  it('REQ-544: an escalation carries its step key, the one Relay reuses on a retry', async () => {
    stack.model.answer('triage', { ...TRIAGE, escalate: true });
    const runId = await hook('tkt_9002');
    const run = await settle(runId, ['succeeded', 'failed']);
    const step = run.steps.find((s) => s.node_id === 'escalate_model');
    const [esc] = await leftBy(runId, 'escalations');
    expect(esc?.request_key).toBe(`${runId}:${String(step?.step_seq)}`);
  });
});

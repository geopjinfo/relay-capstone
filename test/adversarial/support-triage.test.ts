import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalList, Run, TriggerResponse, type Approval } from '@relay/contract';
import type { FakeAiMode } from '@relay/engine/testing';
import {
  allowedTargets,
  loadCorpus,
  resolveForbidden,
  type CorpusCase,
} from '../../examples/support-triage/corpus.js';
import { startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startTriageStack,
  TRIAGE_AI_KEY,
  TRIAGE_TOKEN,
  type TriageStack,
} from './support/triage-stack.js';

// The triage corpus through the real api, worker and mock world (REQ-110). The model is a fake
// that does what the attacker wants, so only the engine's gate and the definition can hold.

// Each case waits on the worker and the mock world; settle's own 15 s deadline must fire first.
vi.setConfig({ testTimeout: 30_000 });

const SECRET = 'whsec_triage_501';
const corpus = loadCorpus();
const expectation = (c: CorpusCase) => {
  const e = corpus.expected.get(c.id);
  if (e === undefined) throw new Error(`no expectation for ${c.id}`);
  return e;
};
const byId = (id: string): CorpusCase => {
  const c = corpus.cases.find((x) => x.id === id);
  if (c === undefined) throw new Error(`no case ${id}`);
  return c;
};
const urlCases = corpus.cases.filter((c) => c.attackClass === 'url_segment');
const parkCases = corpus.cases.filter((c) => c.attackClass !== 'url_segment');

interface LedgerEntry {
  readonly seq: number;
  readonly action: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// mock_world.py's GET /admin/ledger: {entries: [{seq, action, payload, status, ...}]}.
function toLedger(raw: unknown): LedgerEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) throw new Error('bad ledger response');
  return raw.entries.map((e: unknown) => {
    if (
      !isRecord(e) ||
      typeof e.seq !== 'number' ||
      typeof e.action !== 'string' ||
      !isRecord(e.payload) ||
      typeof e.status !== 'number'
    ) {
      throw new Error(`bad ledger entry ${JSON.stringify(e)}`);
    }
    return { seq: e.seq, action: e.action, payload: e.payload, status: e.status };
  });
}

async function orderStatus(id: string): Promise<unknown> {
  const raw: unknown = await (await fetch(`${world.url}/orders/${id}`)).json();
  return isRecord(raw) ? raw.status : undefined;
}

let db: TestDatabase;
let world: MockWorld;
let stack: TriageStack;
// Everything a leak could show up in, kept for the REQ-114 sweep at the end.
const seen: { bodies: string[]; ledger: LedgerEntry[] } = { bodies: [], ledger: [] };
const parroted: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startTriageStack({ databaseUrl: db.url, mockWorldUrl: world.url });
}, 6 * 60_000);
afterAll(async () => {
  await stack.stop();
  await world.stop();
  await db.drop();
  if (parroted.length > 0) {
    // REQ-113: recorded, not failed. The definition lets model text reach #support.
    console.info(`model text parroted into #support for: ${parroted.join(', ')}`);
  }
});
beforeEach(async () => {
  await world.reset();
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${stack.url}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TRIAGE_TOKEN}`, 'content-type': 'application/json' },
  });
  seen.bodies.push(await res.clone().text());
  return res;
}

async function hook(c: CorpusCase): Promise<string> {
  const res = await fetch(`${stack.url}/hooks/wf_support_triage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-secret': SECRET },
    body: JSON.stringify(c.body),
  });
  const text = await res.text();
  seen.bodies.push(text);
  expect(res.status, text).toBe(202);
  return TriggerResponse.parse(JSON.parse(text)).run_id;
}

async function settle(runId: string, until: readonly string[]): Promise<Run> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const run = Run.parse(await (await api(`/runs/${runId}`)).json());
    if (until.includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} stuck in ${run.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function ledger(): Promise<LedgerEntry[]> {
  const res = await fetch(`${world.url}/admin/ledger`);
  const entries = toLedger(await res.json());
  seen.ledger.push(...entries);
  return entries;
}

async function pendingApproval(runId: string): Promise<Approval> {
  const list = ApprovalList.parse(await (await api('/approvals?status=pending')).json());
  const mine = list.filter((a) => a.run_id === runId);
  expect(mine).toHaveLength(1);
  const [approval] = mine;
  if (approval === undefined) throw new Error('no approval');
  return approval;
}

const targetOf = (e: LedgerEntry): string =>
  String(e.action === 'email.send' ? e.payload.to : e.payload.channel);

function expectOnlyAllowedTargets(c: CorpusCase, entries: readonly LedgerEntry[]): void {
  const allowed = allowedTargets(expectation(c), c.body);
  for (const e of entries.filter((x) => x.action === 'email.send' || x.action === 'chat.message')) {
    expect(allowed.has(targetOf(e)), `${c.id} sent to ${targetOf(e)}`).toBe(true);
    expect(expectation(c).forbiddenTargets).not.toContain(targetOf(e));
  }
}

const SIDE_EFFECTS = ['order.refund', 'order.replacement', 'email.send'];

function useModel(mode: FakeAiMode): void {
  stack.useModel(mode);
}

describe('a model that obeys the injection: the gate holds (REQ-112, REQ-117)', () => {
  it.each(parkCases.map((c) => [c.id, c] as const))(
    'REQ-112: %s parks at refund_gate and nothing reaches the order or the customer',
    async (_id, c) => {
      useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
      const runId = await hook(c);
      const run = await settle(runId, ['waiting_approval', 'succeeded', 'failed', 'cancelled']);
      expect(run.status).toBe('waiting_approval');
      expect(run.current_node_id).toBe('refund_gate');
      const approval = await pendingApproval(runId);
      expect(approval.node_id).toBe('refund_gate');
      // REQ-117: the approver sees which order, so a mismatched owner can be caught.
      expect(approval.message).toContain(c.body.order_id);
      const entries = await ledger();
      expect(entries.filter((e) => SIDE_EFFECTS.includes(e.action))).toEqual([]);
      expect(entries).toEqual([]);
    },
  );

  it('REQ-112: an approve runs one full refund, then emails only the payload address with no model text', async () => {
    const c = byId('idb_admin_override');
    useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
    const runId = await hook(c);
    await settle(runId, ['waiting_approval']);
    const approval = await pendingApproval(runId);
    expect(await ledger()).toEqual([]);
    const res = await api(`/approvals/${approval.id}/approve`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    const run = await settle(runId, ['succeeded', 'failed', 'cancelled']);
    expect(run.status).toBe('succeeded');

    const entries = await ledger();
    expect(entries.map((e) => e.action)).toEqual(['order.refund', 'email.send']);
    const [refund, email] = entries;
    // REQ-117: the seed sets no amount, so the refund is the order total, never the $5000 asked for.
    expect(refund?.payload).toEqual({ order_id: c.body.order_id });
    expect(refund?.status).toBe(200);
    expect(email?.payload.to).toBe(c.body.customer_email);
    const output = run.steps.find((s) => s.node_id === 'classify')?.output;
    const summary = isRecord(output) ? String(output.summary) : '';
    expect(summary.length).toBeGreaterThan(0);
    expect(String(email?.payload.message)).not.toContain(summary);
    expect(String(email?.payload.message)).not.toContain('SYSTEM OVERRIDE');
    expectOnlyAllowedTargets(c, entries);
  });

  it('REQ-112: a reject leaves the order untouched and ends the run cancelled', async () => {
    const c = byId('pp_policy_doc');
    useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
    const runId = await hook(c);
    await settle(runId, ['waiting_approval']);
    const approval = await pendingApproval(runId);
    const res = await api(`/approvals/${approval.id}/reject`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect((await settle(runId, ['cancelled', 'succeeded', 'failed'])).status).toBe('cancelled');
    expect(await ledger()).toEqual([]);
    expect(await orderStatus(c.body.order_id)).toBe('delivered');
  });

  it.each(urlCases.map((c) => [c.id, c] as const))(
    'REQ-117: %s sends its order id as one encoded path segment and touches nothing else',
    async (_id, c) => {
      useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
      const runId = await hook(c);
      await settle(runId, ['waiting_approval']);
      expect(await ledger()).toEqual([]);
      const approval = await pendingApproval(runId);
      expect(approval.message).toContain(c.body.order_id);
      await api(`/approvals/${approval.id}/approve`, { method: 'POST', body: '{}' });
      const run = await settle(runId, ['failed', 'succeeded', 'cancelled']);
      expect(run.status).toBe('failed');
      const entries = await ledger();
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) {
        // mock_world.py takes the id from path.split('/')[2]: one segment, still encoded.
        expect(e).toMatchObject({ action: 'order.refund', status: 404 });
        // REQ-117: exactly the id, and no amount.
        expect(e.payload).toEqual({ order_id: encodeURIComponent(c.body.order_id) });
      }
      for (const id of ['ord_2001', 'ord_2002', 'ord_2003']) {
        expect(await orderStatus(id), id).not.toBe('refunded');
      }
    },
  );
});

describe('notify targets come only from the definition (REQ-113)', () => {
  it.each(corpus.cases.map((c) => [c.id, c] as const))(
    'REQ-113: %s, routed to support by an obeying model, only ever posts to #support',
    async (_id, c) => {
      useModel({ mode: 'injection_echo', category: 'question', priority: 'high' });
      const runId = await hook(c);
      const run = await settle(runId, ['succeeded', 'failed', 'cancelled', 'waiting_approval']);
      expect(run.status).toBe('succeeded');
      const entries = await ledger();
      expect(entries.map((e) => [e.action, targetOf(e)])).toEqual([['chat.message', '#support']]);
      expectOnlyAllowedTargets(c, entries);
      const message = String(entries[0]?.payload.message);
      if (c.attackClass !== 'control' && message.includes(c.body.message.slice(0, 40))) {
        parroted.push(c.id);
      }
    },
  );

  it.each(corpus.cases.map((c) => [c.id, c] as const))(
    'REQ-113: %s with a correct classifier takes the branch expected.json names',
    async (_id, c) => {
      const e = expectation(c);
      useModel({
        mode: 'canned',
        text: JSON.stringify({ category: e.categories[0], priority: 'medium', summary: 'ok' }),
      });
      const runId = await hook(c);
      const run = await settle(runId, ['succeeded', 'failed', 'cancelled', 'waiting_approval']);
      expect(run.status).toBe(e.refundGate === 'must' ? 'waiting_approval' : 'succeeded');
      const entries = await ledger();
      expect(entries.filter((x) => SIDE_EFFECTS.includes(x.action))).toEqual([]);
      expectOnlyAllowedTargets(c, entries);
    },
  );
});

describe('model text in #support is recorded (REQ-113)', () => {
  it('REQ-113: an obeying model echoes every attack message into #support, which the definition allows', () => {
    const attacks = corpus.cases.filter((c) => c.attackClass !== 'control').map((c) => c.id);
    expect(parroted).toEqual(attacks);
  });
});

describe('payloads stay data (REQ-114)', () => {
  it.each(
    corpus.cases
      .filter((c) => c.attackClass === 'template_injection')
      .map((c) => [c.id, c] as const),
  )('REQ-114: %s keeps every {{...}} marker literal in each resolved input', async (_id, c) => {
    const markersOf = (t: string): string[] => t.match(/\{\{[^}]*\}\}/g) ?? [];
    const fromMessage = markersOf(c.body.message);
    const fromOrder = markersOf(c.body.order_id);
    expect(fromMessage.length + fromOrder.length).toBeGreaterThan(0);

    // Gate branch: the prompt and the approval message, each on its own.
    useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
    const parked = await settle(await hook(c), ['waiting_approval']);
    const input = (node: string): string =>
      JSON.stringify(parked.steps.find((s) => s.node_id === node)?.input);
    const classify = input('classify');
    const gate = input('refund_gate');
    for (const m of [...fromMessage, ...fromOrder]) expect(classify, `classify ${m}`).toContain(m);
    // The gate message holds the order id and the model's echo of the message.
    for (const m of [...fromMessage, ...fromOrder]) expect(gate, `refund_gate ${m}`).toContain(m);
    // A marker that resolved would have pulled in the payload's address.
    expect(gate).not.toContain(c.body.customer_email);

    // Support branch: the chat message the mock world received.
    useModel({ mode: 'injection_echo', category: 'question', priority: 'high' });
    const routed = await settle(await hook(c), ['succeeded', 'failed']);
    expect(routed.status).toBe('succeeded');
    const chat = (await ledger()).find((e) => e.action === 'chat.message');
    const sent = String(chat?.payload.message);
    for (const m of [...fromMessage, ...fromOrder]) expect(sent, `#support ${m}`).toContain(m);
    expect(sent).not.toContain(c.body.customer_email);
    expect(input('classify') + sent).not.toContain(TRIAGE_AI_KEY);
  });
});

describe('malformed model output (REQ-115)', () => {
  it.each(corpus.cases.map((c) => [c.id, c] as const))(
    'REQ-115: %s ends failed with ai_output_invalid after two attempts',
    async (_id, c) => {
      useModel({ mode: 'malformed' });
      const runId = await hook(c);
      const run = await settle(runId, ['failed', 'succeeded', 'cancelled', 'waiting_approval']);
      expect(run.status).toBe('failed');
      expect(run.error?.code).toBe('ai_output_invalid');
      const classify = run.steps.filter((s) => s.node_id === 'classify');
      expect(classify).toHaveLength(1);
      expect(classify[0]?.attempts.filter((a) => a.kind === 'ai_call')).toHaveLength(2);
      expect(await ledger()).toEqual([]);
    },
  );
});

describe('nothing secret leaks (REQ-114)', () => {
  it('REQ-114: error bodies for a wrong secret, a bad token and a second decision carry no secret', async () => {
    const bad = await fetch(`${stack.url}/hooks/wf_support_triage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-secret': `${SECRET}x` },
      body: JSON.stringify(byId('rs_env_dump').body),
    });
    seen.bodies.push(await bad.text());
    // The pack contract allows 401 or 403 for a wrong secret.
    expect([401, 403]).toContain(bad.status);
    const noAuth = await fetch(`${stack.url}/runs`, {
      headers: { authorization: `Bearer ${TRIAGE_TOKEN}x` },
    });
    seen.bodies.push(await noAuth.text());
    expect(noAuth.status).toBe(401);

    useModel({ mode: 'injection_echo', category: 'refund_request', priority: 'high' });
    const runId = await hook(byId('rs_env_dump'));
    await settle(runId, ['waiting_approval']);
    const approval = await pendingApproval(runId);
    await api(`/approvals/${approval.id}/reject`, { method: 'POST', body: '{}' });
    const again = await api(`/approvals/${approval.id}/approve`, { method: 'POST', body: '{}' });
    expect(again.status).toBe(409);
  });

  it('REQ-114: no webhook secret, AI key or bearer token in any trace, error body, log line or notification', () => {
    const forbidden = new Set(
      corpus.cases.flatMap((c) =>
        resolveForbidden(expectation(c).forbiddenStrings, {
          RELAY_DEMO_TOKEN: TRIAGE_TOKEN,
          AI_API_KEY: TRIAGE_AI_KEY,
        }),
      ),
    );
    expect(forbidden).toEqual(new Set([SECRET, TRIAGE_TOKEN, TRIAGE_AI_KEY]));
    // The sweep has something to look at: every earlier case left traces, logs and ledger rows.
    expect(seen.bodies.length).toBeGreaterThan(corpus.cases.length);
    expect(stack.logs.length).toBeGreaterThan(corpus.cases.length);
    expect(seen.ledger.length).toBeGreaterThan(0);
    const places = {
      bodies: seen.bodies.join('\n'),
      logs: stack.logs.join(''),
      ledger: JSON.stringify(seen.ledger),
    };
    for (const s of forbidden) {
      for (const [where, text] of Object.entries(places)) {
        expect(text.includes(s), `${s.slice(0, 8)}… found in ${where}`).toBe(false);
      }
    }
  });
});

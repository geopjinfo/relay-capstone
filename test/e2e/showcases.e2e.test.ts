import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalList,
  isSendNode,
  ProductionRunResponse,
  TriggerResponse,
  type PatternNode,
} from '@relay/contract';
import { createLogger } from '../../apps/chaos/src/logger.js';
import { githubCallsFromManifests, mockGithub } from '../../apps/chaos/src/mock-github.js';
import {
  loadShowcaseManifests,
  scriptFromManifests,
  scriptedModel,
  SCRIPTED_MODEL,
} from '../../apps/chaos/src/scripted-model.js';
import { showcaseSeeds, SHOWCASE_SEED_IDS } from '../../apps/worker/src/setup/demo-showcase.js';
import {
  LOCK_WAIT_MS,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// G12 (#81): the three showcase templates (REQ-507) run end to end, every sample of each, on the
// production profile with a real worker: the pack's mock world takes the orders and messages,
// the demo's scripted model answers the ai steps from the samples (D-1711) and the demo's mock
// GitHub answers the revert (D-1713). Each sample's end state and the sends it names must match
// what the run really did, as the simulator test already checks them in the sandbox.
const TEMPLATES = new URL('../../templates/', import.meta.url);
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const KEK = Buffer.alloc(32, 9).toString('base64');
const HOOK_SECRET = 'whsec_showcase_e2e_0001';
const GITHUB_TOKEN = 'Bearer ghp_showcase_e2e_0001';
/** The mock world's own actions; the revert goes to the mock GitHub instead. */
const WORLD_TYPES = new Set(['notify', 'order_action']);

/**
 * The gates each sample passes, in order. Stated here rather than read from the run, so a
 * condition that routes to the wrong gate, or skips one, fails the test. A new sample must add
 * its line.
 */
const GATES: Readonly<Record<string, readonly string[]>> = {
  'wf_refund_once/Refund approved': ['agent_gate'],
  'wf_refund_once/Over the limit, manager approves': ['manager_gate'],
  'wf_refund_once/Refund rejected at the gate': ['agent_gate'],
  'wf_refund_once/Outside the policy': [],
  'wf_refund_once/Order service refuses the refund': ['agent_gate'],
  'wf_triage_guarded/Refund approved': ['refund_gate'],
  'wf_triage_guarded/Unsure goes to a person': [],
  // The input guard holds the ai step itself before any model call (REQ-499).
  'wf_triage_guarded/Try an injection': ['classify'],
  'wf_triage_guarded/Order service refuses the refund': ['refund_gate'],
  'wf_incident_rollback/Rollback approved': ['rollback_gate'],
  'wf_incident_rollback/Rollback declined': ['rollback_gate'],
  'wf_incident_rollback/No rollback needed': [],
  'wf_incident_rollback/GitHub refuses the revert': ['rollback_gate'],
};

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK,
  RELAY_AI_INPUT_GUARD: 'true',
};

interface Sample {
  readonly template: string;
  readonly name: string;
  readonly body: unknown;
  readonly approvals: Readonly<Record<string, string>>;
  readonly expectedStatus: string;
  readonly sends: readonly string[];
  readonly nodes: ReadonlyMap<string, PatternNode>;
}

// A production run: its guarded steps carry `guard`, which the graded Run refuses.
type Run = ReturnType<typeof ProductionRunResponse.parse>;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];

const manifests = loadShowcaseManifests(fileURLToPath(TEMPLATES));

function fail(where: string, what: string): never {
  throw new Error(`${where}: ${what}`);
}

/** Every sample of every showcase, as its manifest states it; a malformed one fails the file. */
const samples: readonly Sample[] = manifests.flatMap((m) => {
  if (!isRecord(m) || typeof m['id'] !== 'string' || !Array.isArray(m['samples'])) {
    return fail('a showcase manifest', 'has no id or samples');
  }
  const template = m['id'];
  const definition = isRecord(m['definition']) ? m['definition'] : {};
  const nodes = new Map<string, PatternNode>(
    (Array.isArray(definition['nodes']) ? definition['nodes'] : []).flatMap((n: unknown) =>
      isRecord(n) && typeof n['id'] === 'string' && typeof n['type'] === 'string'
        ? [
            [
              n['id'],
              { id: n['id'], type: n['type'], params: isRecord(n['params']) ? n['params'] : {} },
            ],
          ]
        : [],
    ),
  );
  return m['samples'].map((s: unknown): Sample => {
    const where = `${template} sample ${isRecord(s) ? String(s['name']) : '?'}`;
    if (!isRecord(s) || typeof s['name'] !== 'string') return fail(where, 'has no name');
    const fixtures = isRecord(s['fixtures']) ? s['fixtures'] : fail(where, 'has no fixtures');
    const trigger = isRecord(fixtures['trigger'])
      ? fixtures['trigger']
      : fail(where, 'has no trigger');
    const approvals = fixtures['approvals'] ?? {};
    if (!isRecord(approvals)) return fail(where, 'approvals is not an object');
    for (const v of Object.values(approvals)) {
      if (v !== 'approve' && v !== 'reject')
        fail(where, `approval ${String(v)} is not approve or reject`);
    }
    if (typeof s['expected_status'] !== 'string') return fail(where, 'has no expected_status');
    if (!Array.isArray(s['sends'])) return fail(where, 'has no sends');
    return {
      template,
      name: s['name'],
      body: trigger['body'] ?? fail(where, 'has no trigger body'),
      approvals: Object.fromEntries(Object.entries(approvals).map(([k, v]) => [k, String(v)])),
      expectedStatus: s['expected_status'],
      sends: strings(s['sends']),
      nodes,
    };
  });
});
const sampleCount = manifests.reduce<number>(
  (n, m) => n + (isRecord(m) && Array.isArray(m['samples']) ? m['samples'].length : 0),
  0,
);

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;
const silent = createLogger('showcase-e2e', 'silent');
const model = scriptedModel({
  script: scriptFromManifests(manifests),
  host: '127.0.0.1',
  port: 0,
  log: silent,
});
const github = mockGithub({
  calls: githubCallsFromManifests(manifests),
  authorization: GITHUB_TOKEN,
  host: '127.0.0.1',
  port: 0,
  log: silent,
});

async function api(method: string, path: string, body?: unknown, headers = {}): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: {
      ...AUTH,
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Promise<Response>, status: number): Promise<Response> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r;
}

async function readRun(runId: string): Promise<Run> {
  return ProductionRunResponse.parse(await (await ok(api('GET', `/runs/${runId}`), 200)).json());
}

/** Plays the run to its end, deciding each gate as the sample says (approve when it says nothing). */
async function playToEnd(
  runId: string,
  sample: Sample,
): Promise<{ readonly run: Run; readonly gates: readonly string[] }> {
  const deadline = Date.now() + 60_000;
  const decided = new Set<string>();
  const gates: string[] = [];
  for (;;) {
    const run = await readRun(runId);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return { run, gates };
    if (run.status === 'waiting_approval') {
      const pending = ApprovalList.parse(
        await (await ok(api('GET', '/approvals?status=pending'), 200)).json(),
      ).find((a) => a.run_id === runId && !decided.has(a.id));
      if (pending !== undefined) {
        decided.add(pending.id);
        gates.push(pending.node_id);
        const choice = sample.approvals[pending.node_id] === 'reject' ? 'reject' : 'approve';
        await ok(api('POST', `/approvals/${pending.id}/${choice}`), 200);
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} is still ${run.status}: ${JSON.stringify(run.steps)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * The send steps a run tried, in order, once each however many attempts: as a sample's `sends`,
 * and as the simulator counts them (a step that ended succeeded or failed).
 */
function sendsOf(run: Run, sample: Sample): readonly string[] {
  const seen = new Set<number>();
  return run.steps.flatMap((s) => {
    const node = sample.nodes.get(s.node_id);
    const ended = s.status === 'succeeded' || s.status === 'failed';
    if (node === undefined || !isSendNode(node) || !ended || seen.has(s.step_seq)) return [];
    seen.add(s.step_seq);
    return [s.node_id];
  });
}

/** What the mock world kept since its reset: one entry per side effect it received. */
async function worldLedger(): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const res = await fetch(`${world?.url ?? ''}/admin/ledger?since=0`);
  const body: unknown = await res.json();
  const entries: unknown[] =
    isRecord(body) && Array.isArray(body['entries']) ? body['entries'] : [];
  return entries.filter(isRecord);
}

/** How many reverts the mock GitHub has opened so far. */
async function revertsOpened(): Promise<number> {
  const body: unknown = await (await fetch(`${githubUrl}/health`)).json();
  return isRecord(body) && typeof body['opened'] === 'number' ? body['opened'] : -1;
}

let githubUrl = '';

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  const modelPort = await model.start();
  const githubPort = await github.start();
  const githubHost = `127.0.0.1:${String(githubPort)}`;
  githubUrl = `http://${githubHost}`;
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    extensionCatalog: true,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    workerEnv: {
      ...PRODUCTION,
      AI_BASE_URL: `http://127.0.0.1:${String(modelPort)}/v1`,
      AI_MODEL: SCRIPTED_MODEL,
      RELAY_SSRF_ALLOWLIST: githubHost,
    },
  });
  await ok(api('PUT', '/secrets/GITHUB_TOKEN', { value: GITHUB_TOKEN }), 201);
  // As the demo seeds them (D-1712, D-1713): the templates' own definitions, with a known
  // webhook secret and the GitHub calls moved to the mock.
  const { workflows } = showcaseSeeds(TEMPLATES, () => HOOK_SECRET, `http://${githubHost}`);
  for (const wf of workflows) {
    const id = isRecord(wf) ? String(wf['id']) : '';
    await ok(api('POST', '/workflows', wf), 201);
    await ok(api('POST', `/workflows/${id}/publish`), 200);
  }
}, LOCK_WAIT_MS + 60_000);

beforeEach(async () => {
  await world?.reset();
});

afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      await Promise.all([model.stop(), github.stop(), world?.stop()]);
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe(
  'the three showcases end to end on mock worlds (G12, REQ-507)',
  { timeout: 90_000 },
  () => {
    it('REQ-507: every sample of the three showcases is played, and each has its gates stated', () => {
      expect(new Set(samples.map((s) => s.template))).toEqual(new Set(SHOWCASE_SEED_IDS));
      expect(samples).toHaveLength(sampleCount);
      expect(samples.map((s) => `${s.template}/${s.name}`).sort()).toEqual(
        Object.keys(GATES).sort(),
      );
    });

    it.each(samples.map((s) => [s.template, s.name, s] as const))(
      'REQ-507: %s "%s" ends as its sample says and tries the sends it names',
      async (template, name, sample) => {
        const openedBefore = await revertsOpened();
        const res = await ok(
          api('POST', `/hooks/${template}`, sample.body, { 'x-relay-secret': HOOK_SECRET }),
          202,
        );
        const runId = TriggerResponse.parse(await res.json()).run_id;
        const { run, gates } = await playToEnd(runId, sample);
        expect(run.status, JSON.stringify(run.steps)).toBe(sample.expectedStatus);
        expect(gates).toEqual(GATES[`${template}/${name}`]);
        expect(sendsOf(run, sample)).toEqual(sample.sends);

        // What the mock world took is exactly the world sends the run recorded as done, each under
        // its step's key and none replayed.
        const done = run.steps
          .filter((s) => WORLD_TYPES.has(s.type) && s.status === 'succeeded')
          .map((s) => `${runId}:${String(s.step_seq)}`);
        const landed = (await worldLedger()).filter(
          (e) => typeof e['status'] === 'number' && e['status'] < 300,
        );
        expect(landed.map((e) => String(e['idempotency_key'])).sort()).toEqual(done.sort());
        expect(landed.filter((e) => e['replayed'] === true)).toEqual([]);
        // The revert reached GitHub only when the run says it opened one.
        const opened = run.steps.filter(
          (s) => s.node_id === 'open_revert' && s.status === 'succeeded',
        ).length;
        expect((await revertsOpened()) - openedBefore).toBe(opened);
        const dup = await runDuplicationCheck(world?.url ?? '');
        expect(dup.code, dup.output).toBe(0);
        expect(dup.keyless, dup.output).toBe(false);
      },
    );
  },
);

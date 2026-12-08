import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalList, ProductionRunResponse, TriggerResponse } from '@relay/contract';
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
const SEND_TYPES = new Set(['notify', 'order_action']);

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
}

// A production run: its guarded steps carry `guard`, which the graded Run refuses.
type Run = ReturnType<typeof ProductionRunResponse.parse>;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];

const manifests = loadShowcaseManifests(fileURLToPath(TEMPLATES));

/** Every sample of every showcase, as its manifest states it. */
const samples: readonly Sample[] = manifests.flatMap((m) => {
  if (!isRecord(m) || typeof m['id'] !== 'string' || !Array.isArray(m['samples'])) return [];
  const template = m['id'];
  return m['samples'].flatMap((s: unknown) => {
    if (!isRecord(s) || !isRecord(s['fixtures'])) return [];
    const fixtures = s['fixtures'];
    const trigger = isRecord(fixtures['trigger']) ? fixtures['trigger'] : {};
    const approvals = isRecord(fixtures['approvals']) ? fixtures['approvals'] : {};
    return [
      {
        template,
        name: String(s['name']),
        body: trigger['body'] ?? {},
        approvals: Object.fromEntries(
          Object.entries(approvals).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : [])),
        ),
        expectedStatus: String(s['expected_status']),
        sends: strings(s['sends']),
      },
    ];
  });
});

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
async function playToEnd(runId: string, sample: Sample): Promise<Run> {
  const deadline = Date.now() + 60_000;
  const decided = new Set<string>();
  for (;;) {
    const run = await readRun(runId);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    if (run.status === 'waiting_approval') {
      const pending = ApprovalList.parse(
        await (await ok(api('GET', '/approvals?status=pending'), 200)).json(),
      ).find((a) => a.run_id === runId && !decided.has(a.id));
      if (pending !== undefined) {
        decided.add(pending.id);
        const choice = sample.approvals[pending.node_id] === 'reject' ? 'reject' : 'approve';
        await ok(api('POST', `/approvals/${pending.id}/${choice}`), 200);
      }
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The send steps a run tried, in order, once each however many attempts: as a sample's `sends`. */
function sendsOf(run: Run): readonly string[] {
  const seen = new Set<number>();
  return run.steps.flatMap((s) => {
    const send =
      SEND_TYPES.has(s.type) ||
      (s.type === 'http_request' &&
        'input' in s &&
        isRecord(s.input) &&
        s.input['method'] !== 'GET');
    if (!send || seen.has(s.step_seq) || s.status === 'waiting') return [];
    seen.add(s.step_seq);
    return [s.node_id];
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  const modelPort = await model.start();
  const githubPort = await github.start();
  const githubHost = `127.0.0.1:${String(githubPort)}`;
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
    it('REQ-507: every showcase has samples to play, and the demo seeds all three', () => {
      expect(new Set(samples.map((s) => s.template))).toEqual(new Set(SHOWCASE_SEED_IDS));
      expect(samples.length).toBeGreaterThanOrEqual(SHOWCASE_SEED_IDS.length * 3);
    });

    it.each(samples.map((s) => [s.template, s.name, s] as const))(
      'REQ-507: %s "%s" ends as its sample says and tries the sends it names',
      async (template, _name, sample) => {
        const res = await ok(
          api('POST', `/hooks/${template}`, sample.body, { 'x-relay-secret': HOOK_SECRET }),
          202,
        );
        const runId = TriggerResponse.parse(await res.json()).run_id;
        const run = await playToEnd(runId, sample);
        expect(run.status, JSON.stringify(run.steps)).toBe(sample.expectedStatus);
        expect(sendsOf(run)).toEqual(sample.sends);
        // Nothing the run sent landed twice in the mock world.
        const dup = await runDuplicationCheck(world?.url ?? '');
        expect(dup.code, dup.output).toBe(0);
      },
    );
  },
);

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../../src/cli.js';
import { loadCliConfig } from '../../src/config.js';

interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A fake api: each handler answers one `METHOD /path`, in order of the calls it gets. */
function fakeApi(routes: Record<string, (call: Call) => Response>) {
  const calls: Call[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const call = {
      method: request.method,
      path: url.pathname + url.search,
      headers: request.headers,
      body: await request.text(),
    };
    calls.push(call);
    const handler = routes[`${call.method} ${url.pathname}`];
    return handler === undefined ? Response.json({}, { status: 599 }) : handler(call);
  };
  return { calls, fetch };
}

function run(argv: string[], fetch?: (r: Request) => Promise<Response>) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const done = runCli(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    config: { url: 'http://relay.test', token: 'tok_cli' },
    ...(fetch === undefined ? {} : { fetch }),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  });
  return done.then((code) => ({ code, out, err }));
}

const definition = {
  id: 'wf_cli',
  name: 'CLI',
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message: 'hi' } }],
};
function file(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'relay-cli-')), 'def.json');
  writeFileSync(path, content);
  return path;
}

const step = (seq: number, status: string, error: { code: string } | null = null) => ({
  step_seq: seq,
  node_id: `n${String(seq)}`,
  type: 'notify',
  status,
  error,
});
const runBody = (status: string, steps: unknown[], error: unknown = null) => ({
  run_id: 'run_1',
  status,
  steps,
  error,
});

const chatRow = {
  id: 'wf_chat_intake',
  name: 'Support chat intake',
  description: null,
  version: 1,
  trigger: { type: 'webhook', path: '/hooks/wf_chat_intake' },
  usage: {
    when_to_use: 'A customer typed a message in the support chat widget.\nNot for refunds.',
    input_schema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'The chat session' },
        text: { type: 'string', description: 'What the customer typed' },
        order_id: { type: 'string' },
      },
      additionalProperties: false,
    },
    examples: [{ name: 'question', input: { session_id: 's_1', text: 'Do you ship to Canada?' } }],
    returns: 'One chat message.',
  },
  needs_approval: false,
  side_effects: [],
  ai_steps: 1,
};
const refundRow = {
  id: 'wf_refund_approval',
  name: 'Refund',
  description: null,
  version: 2,
  trigger: { type: 'manual', path: '/workflows/wf_refund_approval/trigger' },
  usage: null,
  needs_approval: true,
  side_effects: ['order_action'],
  ai_steps: 0,
};

describe('relay CLI', () => {
  it('REQ-228: help prints usage; no command or an unknown one is a usage error', async () => {
    expect((await run(['help'])).code).toBe(EXIT.ok);
    expect((await run([])).code).toBe(EXIT.usage);
    const unknown = await run(['deploy']);
    expect([unknown.code, unknown.err[0]]).toEqual([EXIT.usage, 'relay: unknown command deploy']);
    expect((await run(['tail', 'run_1', '--timeout', '0'])).code).toBe(EXIT.usage);
    expect((await run(['publish'])).code).toBe(EXIT.usage);
    expect((await run(['publish', 'wf_cli', '--nope'])).code).toBe(EXIT.usage);
  });

  it('REQ-228: validate sends the file with the token and exits by the verdict', async () => {
    const api = fakeApi({
      'POST /workflows/validate': (c) =>
        Response.json(
          c.body.includes('"entry":"say"')
            ? { valid: true, errors: [], warnings: [], lint: [] }
            : c.body.includes('"entry":"lint"')
              ? {
                  valid: true,
                  errors: [],
                  warnings: [],
                  lint: [
                    {
                      code: 'templated_url_origin',
                      path: 'nodes.0.params.url',
                      node_id: 'lint',
                      message: 'host is templated',
                    },
                  ],
                }
              : {
                  valid: false,
                  errors: [{ code: 'dangling_entry', message: 'entry names no node' }],
                  warnings: [],
                  lint: [],
                },
        ),
    });
    const ok = await run(['validate', file(JSON.stringify(definition))], api.fetch);
    expect([ok.code, ok.out]).toEqual([EXIT.ok, ['valid']]);
    expect(api.calls[0]?.headers.get('authorization')).toBe('Bearer tok_cli');
    expect(JSON.parse(api.calls[0]?.body ?? '')).toEqual(definition);

    const bad = await run(
      ['validate', file(JSON.stringify({ ...definition, entry: 'x' }))],
      api.fetch,
    );
    expect([bad.code, bad.out]).toEqual([
      EXIT.failed,
      ['error dangling_entry: entry names no node', 'invalid'],
    ]);

    // REQ-573: lint is printed but leaves the verdict and exit code alone.
    const linted = await run(
      ['validate', file(JSON.stringify({ ...definition, entry: 'lint' }))],
      api.fetch,
    );
    expect([linted.code, linted.out]).toEqual([
      EXIT.ok,
      ['lint templated_url_origin nodes.0.params.url: host is templated', 'valid'],
    ]);
  });

  it('REQ-228: validate refuses a file that is not a definition before calling the api', async () => {
    const api = fakeApi({});
    const shape = await run(['validate', file('{"id": "wf_x"}')], api.fetch);
    expect(shape.code).toBe(EXIT.failed);
    expect(shape.out.at(-1)).toBe('invalid');
    expect((await run(['validate', file('not json')], api.fetch)).code).toBe(EXIT.usage);
    expect((await run(['validate', '/no/such/file.json'], api.fetch)).code).toBe(EXIT.usage);
    expect(api.calls).toEqual([]);
  });

  it("REQ-228: publish prints warnings, or the api's error and its details", async () => {
    let refuse = false;
    const api = fakeApi({
      'POST /workflows/wf_cli/publish': () =>
        refuse
          ? Response.json(
              {
                error: {
                  code: 'unknown_node_type',
                  message: 'bad node',
                  details: [{ code: 'unknown_node_type', message: 'node x: type nope' }],
                },
              },
              { status: 422 },
            )
          : Response.json({
              id: 'wf_cli',
              warnings: [{ code: 'missing_approval', message: 'no approval' }],
            }),
    });
    const ok = await run(['publish', 'wf_cli'], api.fetch);
    expect([ok.code, ok.out]).toEqual([
      EXIT.ok,
      ['warning missing_approval: no approval', 'published wf_cli'],
    ]);
    refuse = true;
    const no = await run(['publish', 'wf_cli'], api.fetch);
    expect([no.code, no.err]).toEqual([
      EXIT.failed,
      ['422 unknown_node_type: bad node', '  unknown_node_type: node x: type nope'],
    ]);
  });

  it('REQ-228: trigger sends input and Idempotency-Key, and --tail follows the run to success', async () => {
    const polls = [
      runBody('running', [step(1, 'dispatching')]),
      runBody('running', [step(1, 'succeeded'), step(2, 'dispatching')]),
      runBody('succeeded', [step(1, 'succeeded'), step(2, 'succeeded')]),
    ];
    const api = fakeApi({
      'POST /workflows/wf_cli/trigger': () =>
        Response.json({ run_id: 'run_1', status: 'queued' }, { status: 202 }),
      'GET /runs/run_1': () => Response.json(polls.shift()),
    });
    const res = await run(
      ['trigger', 'wf_cli', '--input', '{"order": 7}', '--idempotency-key', 'k-1', '--tail'],
      api.fetch,
    );
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([
      'run run_1 queued',
      'step 1 n1 (notify) dispatching',
      'run run_1 running',
      'step 1 n1 (notify) succeeded',
      'step 2 n2 (notify) dispatching',
      'step 2 n2 (notify) succeeded',
      'run run_1 succeeded',
    ]);
    const [trigger, poll] = api.calls;
    expect(JSON.parse(trigger?.body ?? '')).toEqual({ input: { order: 7 } });
    expect(trigger?.headers.get('idempotency-key')).toBe('k-1');
    expect(poll?.path).toBe('/runs/run_1?steps=summary');
  });

  it('REQ-228: trigger reports a replay and refuses two input sources', async () => {
    const api = fakeApi({
      'POST /workflows/wf_cli/trigger': () =>
        Response.json(
          { run_id: 'run_9', status: 'queued' },
          { status: 202, headers: { 'idempotent-replayed': 'true' } },
        ),
    });
    const res = await run(['trigger', 'wf_cli'], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, ['run run_9 queued (replayed)']]);
    expect(JSON.parse(api.calls[0]?.body ?? '')).toEqual({ input: {} });
    const both = await run(
      ['trigger', 'wf_cli', '--input', '{}', '--input-file', file('{}')],
      api.fetch,
    );
    expect(both.code).toBe(EXIT.usage);
    expect((await run(['trigger', 'wf_cli', '--input', '[1]'], api.fetch)).code).toBe(EXIT.usage);
  });

  it('REQ-228: tail exits 1 for a failed run and 3 when it outlasts the timeout', async () => {
    const failed = fakeApi({
      'GET /runs/run_1': () =>
        Response.json(
          runBody('failed', [step(1, 'failed', { code: 'upstream_5xx' })], {
            code: 'upstream_5xx',
            message: 'shipment failed',
          }),
        ),
    });
    const f = await run(['tail', 'run_1'], failed.fetch);
    expect([f.code, f.out, f.err]).toEqual([
      EXIT.failed,
      ['step 1 n1 (notify) failed upstream_5xx', 'run run_1 failed'],
      ['upstream_5xx: shipment failed'],
    ]);

    const waiting = fakeApi({
      'GET /runs/run_1': () => Response.json(runBody('waiting_approval', [step(1, 'waiting')])),
    });
    const w = await run(['tail', 'run_1', '--interval', '500', '--timeout', '2'], waiting.fetch);
    expect(w.code).toBe(EXIT.timeout);
    expect(waiting.calls).toHaveLength(5);
    expect(w.err).toEqual(['run run_1 still waiting_approval after the timeout']);
  });

  it('REQ-228: a missing run is the api error, and an unreachable api is exit 1', async () => {
    const missing = fakeApi({
      'GET /runs/run_x': () =>
        Response.json({ error: { code: 'not_found', message: 'no run' } }, { status: 404 }),
    });
    const m = await run(['tail', 'run_x'], missing.fetch);
    expect([m.code, m.err]).toEqual([EXIT.failed, ['404 not_found: no run']]);
    const down = await run(['publish', 'wf_cli'], () =>
      Promise.reject(new TypeError('fetch failed')),
    );
    expect([down.code, down.err]).toEqual([
      EXIT.failed,
      ["relay: can't reach http://relay.test: fetch failed"],
    ]);
  });

  it('REQ-625: discover lists every page of published workflows with where to start each', async () => {
    const api = fakeApi({
      'GET /catalog/workflows': (call) =>
        call.path.includes('cursor=c2')
          ? Response.json({ workflows: [refundRow], next_cursor: null })
          : Response.json({ workflows: [chatRow], next_cursor: 'c2' }),
    });
    const r = await run(['discover'], api.fetch);
    expect(r.code).toBe(EXIT.ok);
    expect(api.calls.map((c) => c.path)).toEqual([
      '/catalog/workflows',
      '/catalog/workflows?cursor=c2',
    ]);
    expect(api.calls[0]?.headers.get('authorization')).toBe('Bearer tok_cli');
    expect(r.out).toEqual([
      'wf_chat_intake v1 webhook POST /hooks/wf_chat_intake',
      '  A customer typed a message in the support chat widget.',
      'wf_refund_approval v2 manual POST /workflows/wf_refund_approval/trigger [approval] [changes: order_action]',
      '  (no usage block)',
    ]);
  });

  it('REQ-625: discover <id> shows when to use it, its input fields and examples', async () => {
    const api = fakeApi({
      'GET /catalog/workflows': () =>
        Response.json({ workflows: [refundRow, chatRow], next_cursor: null }),
    });
    const r = await run(['discover', 'wf_chat_intake'], api.fetch);
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toEqual([
      'wf_chat_intake v1: Support chat intake',
      'start: POST /hooks/wf_chat_intake (webhook)',
      'when to use: A customer typed a message in the support chat widget. Not for refunds.',
      'input (no other fields):',
      '  session_id  string  required  The chat session',
      '  text        string  optional  What the customer typed',
      '  order_id    string  optional',
      'example question: {"session_id":"s_1","text":"Do you ship to Canada?"}',
      'returns: One chat message.',
      'approval: no; changes: nothing outside Relay; AI steps: 1',
    ]);
  });

  it('REQ-625: discover of an unknown or usage-less workflow says so', async () => {
    const api = fakeApi({
      'GET /catalog/workflows': () => Response.json({ workflows: [refundRow], next_cursor: null }),
    });
    const missing = await run(['discover', 'wf_nope'], api.fetch);
    expect([missing.code, missing.err]).toEqual([EXIT.failed, ['wf_nope is not published']]);
    const bare = await run(['discover', 'wf_refund_approval'], api.fetch);
    expect(bare.code).toBe(EXIT.ok);
    expect(bare.out).toEqual([
      'wf_refund_approval v2: Refund',
      'start: POST /workflows/wf_refund_approval/trigger (manual)',
      'when to use: not declared (no usage block)',
      'approval: yes; changes: order_action; AI steps: 0',
    ]);
    const denied = fakeApi({
      'GET /catalog/workflows': () =>
        Response.json(
          { error: { code: 'forbidden', message: 'needs workflows:read' } },
          { status: 403 },
        ),
    });
    const d = await run(['discover'], denied.fetch);
    expect([d.code, d.err]).toEqual([EXIT.failed, ['403 forbidden: needs workflows:read']]);
  });

  it('REQ-228: config reads RELAY_URL and RELAY_TOKEN and refuses a bad URL', () => {
    expect(loadCliConfig({})).toEqual({ ok: true, config: { url: 'http://localhost:8080' } });
    expect(loadCliConfig({ RELAY_URL: 'https://relay.example', RELAY_TOKEN: 't' })).toEqual({
      ok: true,
      config: { url: 'https://relay.example', token: 't' },
    });
    expect(loadCliConfig({ RELAY_URL: 'not a url' }).ok).toBe(false);
  });
});

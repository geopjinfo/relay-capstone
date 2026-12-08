import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { fakeApi, run, type Call } from '../support/fake-api.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'relay-380-'));
const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });
const notFound = json({ error: { code: 'not_found', message: 'not found' } }, 404);

const charge = (secret: string, id = 'wf_charge') => ({
  id,
  name: 'Charge',
  trigger: { type: 'manual' },
  entry: 'pay',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'pay',
      type: 'http_request',
      params: {
        method: 'POST',
        url: 'https://pay.example/charges',
        headers: { Authorization: { $secret: secret } },
        body: { nested: [{ token: { $secret: 'WEBHOOK_KEY' } }] },
      },
    },
  ],
});
const plain = {
  id: 'wf_plain',
  name: 'Plain',
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message: 'hi' } }],
};
const withLiteral = {
  ...plain,
  id: 'wf_literal',
  nodes: [
    {
      id: 'get',
      type: 'http_request',
      params: { method: 'GET', url: 'https://x.example', headers: { Authorization: '[Redacted]' } },
    },
  ],
};

const workflowRow = (definition: { id: string }, status = 'published') => ({
  id: definition.id,
  name: 'W',
  description: null,
  status,
  trigger_type: 'manual',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
  published_at: status === 'published' ? '2026-12-08T00:00:00.000Z' : null,
  definition,
});
/** A server that serves version 1 of each given definition. */
function serving(defs: { id: string }[]): Record<string, (call: Call) => Response> {
  const routes: Record<string, (call: Call) => Response> = {};
  for (const d of defs) {
    routes[`GET /workflows/${d.id}`] = json(workflowRow(d));
    routes[`GET /workflows/${d.id}/versions`] = json({
      workflow_id: d.id,
      published_version: 1,
      draft_changed: false,
      versions: [],
      next_before: null,
    });
    routes[`GET /workflows/${d.id}/versions/1`] = json({
      version: 1,
      created_at: '2026-12-08T00:00:00.000Z',
      serving: true,
      workflow_id: d.id,
      definition: d,
    });
  }
  return routes;
}
const secrets = (names: string[], revoked: string[] = []) =>
  json({
    secrets: [
      ...names.map((name) => ({
        name,
        current_version: 1,
        versions: 1,
        updated_at: '2026-12-08T00:00:00.000Z',
      })),
      ...revoked.map((name) => ({
        name,
        current_version: null,
        versions: 1,
        updated_at: '2026-12-08T00:00:00.000Z',
      })),
    ],
  });
const writes = (calls: readonly Call[]) =>
  calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');

function bundleFile(workflows: unknown[], names: string[] = []): string {
  const path = join(tmp(), 'bundle.json');
  writeFileSync(path, JSON.stringify({ relay_bundle: 1, workflows, secrets: names }));
  return path;
}

describe('relay export and import bundles (REQ-380)', () => {
  it('REQ-380: export writes every serving definition and the secret names they use, never a value', async () => {
    const cwd = tmp();
    const api = fakeApi({
      ...serving([charge('STRIPE_KEY'), plain, withLiteral]),
      'GET /workflows': json([
        workflowRow(charge('STRIPE_KEY')),
        workflowRow(plain),
        workflowRow(withLiteral),
      ]),
    });
    const res = await run(['export', '--out', 'out/bundle.json'], api.fetch, { cwd });
    const path = join(cwd, 'out', 'bundle.json');
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([`exported 3 workflows and 2 secret names to ${path}`]);
    expect(res.err).toEqual([
      'wf_literal: a literal credential exports as [Redacted]; a new target needs the value (better, a secret reference), an existing one keeps its own while the URL stays the same',
    ]);
    const bundle: unknown = JSON.parse(readFileSync(path, 'utf8'));
    expect(bundle).toEqual({
      relay_bundle: 1,
      secrets: ['STRIPE_KEY', 'WEBHOOK_KEY'],
      workflows: [charge('STRIPE_KEY'), plain, withLiteral],
    });
  });

  it('REQ-380: export of named workflows skips one that is missing or only a draft, and exits 1', async () => {
    const cwd = tmp();
    const api = fakeApi({
      ...serving([plain]),
      'GET /workflows/wf_gone': notFound,
      'GET /workflows/wf_draft': json(workflowRow({ ...plain, id: 'wf_draft' }, 'draft')),
      'GET /workflows/wf_draft/versions': json({
        workflow_id: 'wf_draft',
        published_version: null,
        draft_changed: true,
        versions: [],
        next_before: null,
      }),
    });
    const res = await run(
      ['export', 'wf_plain', 'wf_gone', 'wf_draft', '--out', 'b.json'],
      api.fetch,
      { cwd },
    );
    expect(res.code).toBe(EXIT.failed);
    expect(res.err).toEqual([
      'skipped wf_gone: not found',
      'skipped wf_draft: no serving version; export --draft takes drafts',
    ]);
    expect(res.out[0]).toMatch(/^exported 1 workflow and 0 secret names to /);
    expect((await run(['export'], api.fetch, { cwd })).code).toBe(EXIT.usage);
  });

  it('REQ-380: import renames secrets with --map-secrets and deploys each workflow', async () => {
    let created = false;
    const api = fakeApi({
      'GET /secrets': secrets(['PAY_TOKEN', 'WEBHOOK_KEY']),
      'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
      'GET /workflows/wf_charge': () =>
        created ? json(workflowRow(charge('PAY_TOKEN')))() : notFound(),
      'GET /workflows/wf_charge/versions': json({
        workflow_id: 'wf_charge',
        published_version: 1,
        draft_changed: false,
        versions: [],
        next_before: null,
      }),
      'GET /workflows/wf_charge/versions/1': json({
        version: 1,
        created_at: '2026-12-08T00:00:00.000Z',
        serving: true,
        workflow_id: 'wf_charge',
        definition: charge('PAY_TOKEN'),
      }),
      'POST /workflows': () => {
        created = true;
        return json(workflowRow(charge('PAY_TOKEN'), 'draft'), 201)();
      },
      'POST /workflows/wf_charge/publish': json({
        ...workflowRow(charge('PAY_TOKEN')),
        warnings: [],
      }),
    });
    const file = bundleFile([charge('STRIPE_KEY')], ['STRIPE_KEY', 'WEBHOOK_KEY']);
    const res = await run(['import', file, '--map-secrets', 'STRIPE_KEY=PAY_TOKEN'], api.fetch);
    expect([res.code, res.err]).toEqual([EXIT.ok, []]);
    expect(res.out).toEqual(['deployed wf_charge version 1']);
    const sent: unknown = JSON.parse(api.calls.find((c) => c.path === '/workflows')?.body ?? '');
    expect(sent).toEqual(charge('PAY_TOKEN'));
  });

  it('REQ-380: import refuses before any write when a secret is missing or revoked, or a mapping is unused', async () => {
    const api = fakeApi({ 'GET /secrets': secrets(['OTHER'], ['WEBHOOK_KEY']) });
    const file = bundleFile([charge('STRIPE_KEY')]);
    const res = await run(['import', file, '--map-secrets', 'NOPE=X'], api.fetch);
    expect(res.code).toBe(EXIT.failed);
    expect(res.err).toEqual([
      '--map-secrets NOPE: no workflow in the bundle uses it',
      'missing secret STRIPE_KEY: create it here first, or map it with --map-secrets',
      'missing secret WEBHOOK_KEY: create it here first, or map it with --map-secrets',
      'nothing imported',
    ]);
    expect(writes(api.calls)).toEqual([]);
  });

  it('REQ-380: --dry-run prints the plan and writes nothing; a bad bundle or map is a usage error', async () => {
    const api = fakeApi({
      'GET /secrets': notFound,
      ...serving([plain]),
      'GET /workflows/wf_new': notFound,
    });
    const file = bundleFile([plain, { ...plain, id: 'wf_new' }]);
    const res = await run(['import', file, '--dry-run'], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, ['unchanged wf_plain', 'would create wf_new']]);
    const edited = bundleFile([{ ...plain, name: 'Edited' }]);
    expect((await run(['import', edited, '--dry-run'], api.fetch)).out).toEqual([
      'would update wf_plain',
    ]);
    expect(writes(api.calls)).toEqual([]);

    const notBundle = join(tmp(), 'x.json');
    writeFileSync(notBundle, JSON.stringify({ workflows: [] }));
    expect((await run(['import', notBundle], api.fetch)).code).toBe(EXIT.usage);
    expect((await run(['import', file, '--map-secrets', 'A=B=C'], api.fetch)).code).toBe(
      EXIT.usage,
    );
    expect((await run(['import', file, '--map-secrets', 'A=B,A=C'], api.fetch)).code).toBe(
      EXIT.usage,
    );
  });

  it('REQ-380: a refused workflow is named and the rest of the bundle still imports', async () => {
    const other = { ...plain, id: 'wf_other' };
    const api = fakeApi({
      'GET /secrets': secrets([]),
      'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
      ...serving([{ ...plain, name: 'Old' }, other]),
      'PUT /workflows/wf_plain': json(
        { error: { code: 'workflow_managed_in_git', message: 'wf_plain is managed in Git' } },
        409,
      ),
      'PUT /workflows/wf_other': json(workflowRow(other, 'draft')),
      'POST /workflows/wf_other/publish': json({ ...workflowRow(other), warnings: [] }),
    });
    const file = bundleFile([plain, other]);
    const res = await run(['import', file, '--force'], api.fetch);
    expect(res.code).toBe(EXIT.failed);
    expect(res.err.join('\n')).toContain('wf_plain:');
    expect(res.err.join('\n')).toContain('managed in Git');
    expect(res.out).toContain('deployed wf_other version 1');
  });

  it('REQ-380: import refuses duplicate ids, entries that are not definitions, and params nested past the limit', async () => {
    const api = fakeApi({});
    let deep: unknown = { $secret: 'DEEP' };
    for (let i = 0; i < 70; i += 1) deep = { a: deep };
    const tooDeep = {
      ...plain,
      id: 'wf_deep',
      nodes: [
        {
          id: 'get',
          type: 'http_request',
          params: { method: 'POST', url: 'https://x.example', body: deep },
        },
      ],
    };
    const file = bundleFile([plain, plain, { id: 'wf_bad' }, tooDeep]);
    const res = await run(['import', file], api.fetch);
    expect(res.code).toBe(EXIT.failed);
    expect(res.err).toEqual([
      'wf_plain is in the bundle twice',
      'not a definition: wf_bad',
      'wf_deep: its params nest deeper than 64 levels',
      'nothing imported',
    ]);
    expect(api.calls).toEqual([]);
  });

  it('REQ-380: swapped names map in one pass; a key that may not list secrets still imports; test cases are left alone', async () => {
    const cwd = tmp();
    mkdirSync(join(cwd, 'relay', 'tests', 'wf_charge'), { recursive: true });
    writeFileSync(join(cwd, 'relay', 'tests', 'wf_charge', 'one.json'), '{}');
    const swapped = {
      ...charge('A'),
      nodes: [
        {
          id: 'pay',
          type: 'http_request',
          params: {
            method: 'POST',
            url: 'https://pay.example/charges',
            headers: { Authorization: { $secret: 'A' }, 'X-Key': { $secret: 'B' } },
          },
        },
      ],
    };
    const api = fakeApi({
      'GET /secrets': json({ error: { code: 'forbidden', message: 'needs secrets:manage' } }, 403),
      'GET /workflows/wf_charge': notFound,
    });
    const res = await run(
      ['import', bundleFile([swapped]), '--map-secrets', 'A=B,B=A', '--dry-run'],
      api.fetch,
      { cwd },
    );
    expect([res.code, res.err]).toEqual([EXIT.ok, []]);
    expect(res.out).toEqual([
      "this key can't list secrets (secrets:manage); publish checks the 2 names",
      'would create wf_charge',
    ]);

    // A real import sends the swap and never touches the tests folder.
    let created = false;
    const live = fakeApi({
      'GET /secrets': secrets(['A', 'B']),
      'POST /workflows/validate': json({ valid: true, errors: [], warnings: [], lint: [] }),
      'GET /workflows/wf_charge': () => (created ? json(workflowRow(swapped))() : notFound()),
      'GET /workflows/wf_charge/versions': json({
        workflow_id: 'wf_charge',
        published_version: 1,
        draft_changed: false,
        versions: [],
        next_before: null,
      }),
      'GET /workflows/wf_charge/versions/1': json({
        version: 1,
        created_at: '2026-12-08T00:00:00.000Z',
        serving: true,
        workflow_id: 'wf_charge',
        definition: swapped,
      }),
      'POST /workflows': () => {
        created = true;
        return json(workflowRow(swapped, 'draft'), 201)();
      },
      'POST /workflows/wf_charge/publish': json({ ...workflowRow(swapped), warnings: [] }),
    });
    const done = await run(
      ['import', bundleFile([swapped]), '--map-secrets', 'A=B,B=A'],
      live.fetch,
      {
        cwd,
      },
    );
    expect(done.code).toBe(EXIT.ok);
    const sent: unknown = JSON.parse(live.calls.find((c) => c.path === '/workflows')?.body ?? '');
    expect(JSON.stringify(sent)).toContain(
      '"Authorization":{"$secret":"B"},"X-Key":{"$secret":"A"}',
    );
    expect(live.calls.some((c) => c.path.includes('/test-cases'))).toBe(false);
  });

  it('REQ-380: export --draft takes drafts, names a webhook secret, and an empty bundle imports nothing without a call', async () => {
    const cwd = tmp();
    const hooked = { ...plain, id: 'wf_hook', trigger: { type: 'webhook', secret: '[Redacted]' } };
    const api = fakeApi({
      'GET /workflows/wf_hook': json(workflowRow(hooked, 'draft')),
      'GET /workflows/wf_hook/versions': json({
        workflow_id: 'wf_hook',
        published_version: null,
        draft_changed: true,
        versions: [],
        next_before: null,
      }),
    });
    const res = await run(['export', 'wf_hook', '--draft', '--out', 'b.json'], api.fetch, { cwd });
    expect(res.code).toBe(EXIT.ok);
    expect(res.err).toEqual([
      'wf_hook: its webhook secret exports as [Redacted]; a new target needs trigger.secret set in the bundle, an existing one keeps its own',
    ]);
    const bundle: unknown = JSON.parse(readFileSync(join(cwd, 'b.json'), 'utf8'));
    expect(bundle).toMatchObject({ workflows: [hooked], secrets: [] });

    const none = fakeApi({});
    const empty = await run(['import', bundleFile([])], none.fetch);
    expect(empty.code).toBe(EXIT.ok);
    expect(none.calls).toEqual([]);
  });
});

import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { ErrorBody } from '@relay/contract';
import type { UnitOfWork } from '@relay/db';
import {
  UNLIMITED_PLAN,
  loadCatalog,
  parseDefinition,
  validateDefinition,
  type WorkflowDefinition,
} from '@relay/engine';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createSetupController } from '../../../src/controllers/setup-controller.js';
import { setupRoutes } from '../../../src/routes/setup-routes.js';
import { createSetupService, type SetupRepos } from '../../../src/services/setup-service.js';
import { catalogJson } from '../../support/api-harness.js';

const path = '/workspace/setup';
const cookie = `__Host-relay_session=${'s'.repeat(43)}`;
const headers = { cookie, 'x-relay-csrf': '1' };

function draftRecord(definition: WorkflowDefinition) {
  const now = new Date();
  return {
    id: definition.id,
    name: definition.name,
    description: null,
    status: 'draft' as const,
    definition,
    createdAt: now,
    updatedAt: now,
    publishedAt: null,
    publishedVersion: null,
  };
}

function harness(
  role: 'owner' | 'admin' = 'owner',
  existing = false,
  plan?: { readonly workflows: number; readonly used: number },
) {
  let row: Awaited<ReturnType<SetupRepos['settings']['get']>>;
  const get = vi.fn<SetupRepos['settings']['get']>(() => Promise.resolve(row));
  const put = vi.fn<SetupRepos['settings']['put']>((key, version, value, actor) => {
    if (version !== (row?.version ?? 0)) return Promise.resolve(undefined);
    const before = row;
    row = { key, value, version: version + 1, changed_by: actor, changed_at: new Date() };
    return Promise.resolve({ before, after: row });
  });
  const listPage = vi.fn<SetupRepos['workflows']['listPage']>().mockResolvedValue({
    workflows: existing
      ? [
          draftRecord({
            id: 'wf_existing',
            name: 'Existing draft',
            trigger: { type: 'manual' },
            entry: '',
            limits: { max_steps: 10 },
            nodes: [],
          }),
        ]
      : [],
    next: null,
  });
  const create = vi
    .fn<SetupRepos['workflows']['create']>()
    .mockImplementation((definition) =>
      Promise.resolve({ kind: 'created', workflow: draftRecord(definition) }),
    );
  const append = vi.fn<SetupRepos['audit']['append']>(() => Promise.resolve());
  const repos: SetupRepos = {
    settings: { get, put },
    workflows: { listPage, create },
    audit: { append },
    ...(plan === undefined
      ? {}
      : {
          plans: {
            current: () =>
              Promise.resolve({
                planKey: 'free',
                limits: { ...UNLIMITED_PLAN.limits, workflows: plan.workflows },
              }),
          },
          planUsage: { used: () => Promise.resolve(plan.used) },
        }),
  };
  const uow: UnitOfWork<SetupRepos> = { transaction: (run) => run(repos) };
  const app = buildApi(
    loadApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_API_KEYS: 'false',
      RELAY_SETUP_WIZARD: 'true',
    }),
    {
      logger: pino({ level: 'silent' }),
      publicRoutes: [],
      platformRoutes: [
        setupRoutes(
          createSetupController(
            createSetupService(uow, plan === undefined ? {} : { planLimits: true }),
          ),
        ),
      ],
      sessions: {
        find: () => Promise.resolve({ userId: 'owner', sessionId: 'session' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'home',
        accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    },
  );
  const read = () => app.inject({ url: path, headers });
  const write = (payload: object, requestHeaders = headers) =>
    app.inject({ method: 'PUT', url: path, headers: requestHeaders, payload });
  return { app, read, write, get, put, create, append };
}

it('REQ-431: only a fresh workspace owner is offered setup', async () => {
  const fresh = harness();
  const existing = harness('owner', true);
  const admin = harness('admin');
  try {
    expect((await fresh.read()).json()).toMatchObject({ progress: { step: 'name', version: 0 } });
    expect((await existing.read()).json()).toEqual({ name: 'Default workspace', progress: null });
    expect((await admin.read()).json()).toEqual({ name: 'Default workspace', progress: null });
    expect((await admin.write({ action: 'skip', version: 0 })).statusCode).toBe(403);
  } finally {
    await Promise.all([fresh.app.close(), existing.app.close(), admin.app.close()]);
  }
});

it.each(['blank', 'showcase'])(
  'REQ-431: saves the name, checks sign-in, supports skipping and resuming, and creates one %s draft',
  async (choice) => {
    const h = harness();
    try {
      expect((await h.write({ action: 'name', name: '  ', version: 0 })).statusCode).toBe(400);
      expect(
        (
          await h.write(
            { action: 'name', name: 'Ops', version: 0 },
            { ...headers, 'x-relay-csrf': '' },
          )
        ).statusCode,
      ).toBe(403);
      expect((await h.write({ action: 'name', name: ' Ops ', version: 0 })).json()).toMatchObject({
        name: 'Ops',
        progress: { step: 'sign_in', version: 1 },
      });
      expect((await h.write({ action: 'check_sign_in', version: 1 })).statusCode).toBe(200);
      expect((await h.write({ action: 'skip', version: 2 })).statusCode).toBe(200);
      expect((await h.read()).json()).toMatchObject({
        name: 'Ops',
        progress: { step: 'invite', paused: true, version: 3 },
      });
      expect((await h.write({ action: 'resume', version: 3 })).statusCode).toBe(200);
      expect((await h.write({ action: 'continue', version: 4 })).statusCode).toBe(200);
      const payload = { action: 'finish', choice, version: 5 };
      const race = await Promise.all([h.write(payload), h.write(payload)]);
      expect(race.map((result) => result.statusCode).sort()).toEqual([200, 409]);
      expect(h.create).toHaveBeenCalledOnce();
      const draft = h.create.mock.calls[0]?.[0];
      expect(draft?.nodes.length).toBe(choice === 'blank' ? 0 : 3);
      const parsed = parseDefinition(draft);
      if (!parsed.ok) throw new Error('Setup must create a readable draft');
      if (choice === 'showcase') {
        expect(validateDefinition(parsed.definition, loadCatalog(catalogJson)).ok).toBe(true);
      }
      expect((await h.read()).json()).toMatchObject({
        progress: { step: 'complete', workflow_id: draft?.id },
      });
    } finally {
      await h.app.close();
    }
  },
);

it("REQ-752: in multi mode the starter workflow past the plan's workflows is 409 and setup stays on its step", async () => {
  const h = harness('owner', false, { workflows: 1, used: 1 });
  try {
    expect((await h.write({ action: 'name', name: 'Ops', version: 0 })).statusCode).toBe(200);
    expect((await h.write({ action: 'check_sign_in', version: 1 })).statusCode).toBe(200);
    expect((await h.write({ action: 'continue', version: 2 })).statusCode).toBe(200);
    const writes = h.put.mock.calls.length;
    const audits = h.append.mock.calls.length;
    const refused = await h.write({ action: 'finish', choice: 'blank', version: 3 });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ErrorBody.parse(refused.json()).error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.workflows', message: '1 of 1 used' }],
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.put.mock.calls.length).toBe(writes);
    expect(h.append.mock.calls.length).toBe(audits);
    expect((await h.read()).json()).toMatchObject({ progress: { step: 'workflow', version: 3 } });
  } finally {
    await h.app.close();
  }
});

it('REQ-431: back returns one step and keeps the saved name; never before the first step, while paused or once complete', async () => {
  const h = harness();
  try {
    expect((await h.write({ action: 'back', version: 0 })).statusCode).toBe(409);
    expect((await h.write({ action: 'name', name: 'Ops', version: 0 })).statusCode).toBe(200);
    expect((await h.write({ action: 'check_sign_in', version: 1 })).statusCode).toBe(200);
    expect((await h.write({ action: 'back', version: 2 })).json()).toMatchObject({
      name: 'Ops',
      progress: { step: 'sign_in', version: 3 },
    });
    expect((await h.write({ action: 'back', version: 3 })).json()).toMatchObject({
      name: 'Ops',
      progress: { step: 'name', version: 4 },
    });
    expect((await h.write({ action: 'name', name: 'Ops', version: 4 })).statusCode).toBe(200);
    expect((await h.write({ action: 'skip', version: 5 })).statusCode).toBe(200);
    expect((await h.write({ action: 'back', version: 6 })).statusCode).toBe(409);
    expect((await h.write({ action: 'resume', version: 6 })).statusCode).toBe(200);
    expect((await h.write({ action: 'check_sign_in', version: 7 })).statusCode).toBe(200);
    expect((await h.write({ action: 'continue', version: 8 })).statusCode).toBe(200);
    expect((await h.write({ action: 'back', version: 9 })).json()).toMatchObject({
      progress: { step: 'invite', version: 10 },
    });
    expect((await h.write({ action: 'continue', version: 10 })).statusCode).toBe(200);
    expect((await h.write({ action: 'finish', choice: 'blank', version: 11 })).statusCode).toBe(
      200,
    );
    expect((await h.write({ action: 'back', version: 12 })).statusCode).toBe(409);
  } finally {
    await h.app.close();
  }
});

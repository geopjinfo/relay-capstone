import { readFileSync } from 'node:fs';
import type { PageKey, UnitOfWork } from '@relay/db';
import { loadCatalog, parseDefinition } from '@relay/engine';
import { describe, expect, it, vi } from 'vitest';
import {
  createSecurityPostureService,
  type SecurityPostureRepositories,
} from '../../../src/services/security-posture-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const parsed = parseDefinition({
  id: 'wf',
  name: 'Hook',
  trigger: { type: 'webhook', secret: 'whsec_x' },
  limits: { max_steps: 5 },
  entry: 'say',
  nodes: [
    { id: 'say', type: 'notify', params: { channel: 'email', to: 'a@example.com', message: 'hi' } },
  ],
});
if (!parsed.ok) throw new Error('bad definition');
const hook = parsed.definition;

function setup(
  workflowCount: number,
  opts: Partial<Parameters<typeof createSecurityPostureService>[0]> = {},
) {
  const page = vi.fn(({ limit, after }: { limit: number; after?: PageKey }) => {
    const start = after === undefined ? 0 : Number(after.id);
    const end = Math.min(start + limit, workflowCount);
    const workflows = Array.from({ length: end - start }, (_, i) => ({
      id: `wf_${String(start + i).padStart(5, '0')}`,
      version: 1,
      definition: hook,
    }));
    return Promise.resolve({
      workflows,
      next:
        end < workflowCount ? { createdAt: '1970-01-01T00:00:00.000000Z', id: String(end) } : null,
    });
  });
  const repos = {
    workflows: { listServingPage: page },
    apiKeys: { list: vi.fn(() => Promise.resolve([])) },
    secrets: { list: vi.fn(() => Promise.resolve([])) },
    members: {
      withoutTotp: vi.fn(() =>
        Promise.resolve([{ user_id: 'usr_1', email: 'a@example.com', role: 'admin' as const }]),
      ),
    },
    auditRead: { latest: vi.fn(() => Promise.resolve([])) },
    acceptances: { list: vi.fn(() => Promise.resolve([])) },
  } satisfies SecurityPostureRepositories;
  const uow: UnitOfWork<SecurityPostureRepositories> = { transaction: (fn) => fn(repos) };
  const service = createSecurityPostureService({
    uow,
    catalog,
    demoTokenAccepted: false,
    apiKeys: false,
    secrets: false,
    aiInputGuard: true,
    ssoMfaUnchecked: false,
    totpRequired: () => Promise.resolve(false),
    now: () => new Date('2026-12-08T00:00:00Z'),
    ...opts,
  });
  return { service, repos, page };
}

async function read(s: ReturnType<typeof setup>['service']) {
  const res = await s.read();
  if (!res.ok) throw new Error('read failed');
  return res.value;
}

describe('security posture service (REQ-600)', () => {
  it('REQ-600: checks at most 1,000 published workflows and says when it stopped', async () => {
    const exact = setup(1_000);
    const full = await read(exact.service);
    expect(full.truncated).toBe(false);
    expect(full.warnings.filter((w) => w.code === 'webhook_unsigned')).toHaveLength(1_000);
    expect(exact.page).toHaveBeenCalledTimes(5);

    const over = setup(1_001);
    const cut = await read(over.service);
    expect(cut.truncated).toBe(true);
    expect(cut.warnings.filter((w) => w.code === 'webhook_unsigned')).toHaveLength(1_000);
    expect(cut.warnings.map((w) => w.targetId)).not.toContain('wf_01000');
  });

  it('REQ-600: no demo token, key, secret or MFA warning, and no reads, when those do not apply', async () => {
    const { service, repos } = setup(0);
    const v = await read(service);
    expect(v.warnings).toEqual([]);
    expect(repos.apiKeys.list).not.toHaveBeenCalled();
    expect(repos.secrets.list).not.toHaveBeenCalled();
    expect(repos.members.withoutTotp).not.toHaveBeenCalled();
  });

  it('REQ-600: the demo token and an SSO admin with no checked factor warn; required TOTP clears the admin', async () => {
    const on = setup(0, { demoTokenAccepted: true, ssoMfaUnchecked: true });
    expect((await read(on.service)).warnings.map((w) => w.code)).toEqual([
      'demo_token_accepted',
      'admin_without_mfa',
    ]);
    const required = setup(0, {
      ssoMfaUnchecked: true,
      totpRequired: () => Promise.resolve(true),
    });
    expect((await read(required.service)).warnings).toEqual([]);
    expect(required.repos.members.withoutTotp).not.toHaveBeenCalled();
  });

  it('REQ-600: refused sign-ins and highlights are read over 7 and 30 days, 20 each', async () => {
    const { service, repos } = setup(0);
    await read(service);
    expect(repos.auditRead.latest.mock.calls).toEqual([
      [
        {
          from: '2026-12-01T00:00:00.000Z',
          areas: ['auth'],
          outcomes: ['failure', 'denied'],
          orDenied: false,
        },
        20,
      ],
      [
        {
          from: '2026-11-08T00:00:00.000Z',
          areas: ['members', 'api_keys', 'secrets', 'webhooks', 'platform', 'data'],
          outcomes: [],
          orDenied: true,
        },
        20,
      ],
    ]);
  });
});

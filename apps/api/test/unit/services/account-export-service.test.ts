import { describe, expect, it, vi } from 'vitest';
import type { AccountExportSummary, CreateAccountExportOutcome, UnitOfWork } from '@relay/db';
import {
  createAccountExportService,
  type AccountExportRepositories,
} from '../../../src/services/account-export-service.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const MAIL = { publicUrl: 'https://relay.example', product: 'Relay' };

function setup(outcome: CreateAccountExportOutcome, opts: { mail?: boolean } = {}) {
  const made: AccountExportSummary[] = [];
  const enqueued: { template: string; to: string }[] = [];
  const appended: unknown[] = [];
  const repos: AccountExportRepositories = {
    exports: {
      create: vi.fn((_user: string, id: string) => {
        if (outcome === 'created') {
          made.unshift({
            id,
            createdAt: new Date(NOW),
            expiresAt: new Date(NOW + 7 * 86_400_000),
            bytes: 512,
          });
        }
        return Promise.resolve(outcome);
      }),
      list: vi.fn(() => Promise.resolve(made)),
      document: vi.fn(() => Promise.resolve(null)),
    },
    account: {
      profile: vi.fn(() =>
        Promise.resolve({
          id: 'usr_1',
          email: 'mia@example.com',
          displayName: null,
          emailVerified: true,
          createdAt: new Date(NOW),
          passwordHash: null,
          totpEnabled: false,
        }),
      ),
    },
    outbox: {
      enqueue: vi.fn((e: { template: string; to: string }) => {
        enqueued.push({ template: e.template, to: e.to });
        return Promise.resolve();
      }),
    },
    audit: {
      append: vi.fn((e: unknown) => {
        appended.push(e);
        return Promise.resolve();
      }),
    },
  };
  const uow: UnitOfWork<AccountExportRepositories> = { transaction: (fn) => fn(repos) };
  const service = createAccountExportService({
    uow,
    mail: opts.mail === false ? null : MAIL,
    now: () => NOW,
  });
  return { service, made, enqueued, appended };
}

describe('export my data (REQ-726 part three, D-2407)', () => {
  it('REQ-726: an export emails the person a notice and is audited with its size', async () => {
    const { service, enqueued, appended } = setup('created');
    const res = await service.create('usr_1');
    expect(res.ok && res.value.emailed).toBe(true);
    expect(res.ok && res.value.id).toMatch(/^exp_[0-9a-f-]{36}$/);
    expect(enqueued).toEqual([{ template: 'data_export', to: 'mia@example.com' }]);
    expect(appended).toMatchObject([
      { action: 'account_data_exported', summary: { bytes: 512, emailed: true } },
    ]);
  });

  it('REQ-726: without account email the export is built and nothing is queued', async () => {
    const { service, enqueued } = setup('created', { mail: false });
    const res = await service.create('usr_1');
    expect(res.ok && res.value.emailed).toBe(false);
    expect(enqueued).toEqual([]);
  });

  it('REQ-726: a second export within the hour is rate limited until the hour is up', async () => {
    const { service, made } = setup('too_soon');
    made.push({
      id: 'exp_x',
      createdAt: new Date(NOW - 20 * 60_000),
      expiresAt: new Date(NOW + 86_400_000),
      bytes: 1,
    });
    const res = await service.create('usr_1');
    expect(res.ok ? null : res.error).toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 40 * 60,
    });
  });

  it('REQ-726: a user gone since sign-in gets 401, and an unknown export 404', async () => {
    const { service } = setup('not_found');
    const res = await service.create('usr_1');
    expect(res.ok ? null : res.error.code).toBe('unauthorized');
    const file = await service.download('usr_1', 'exp_nope');
    expect(file.ok ? null : file.error.code).toBe('not_found');
  });
});

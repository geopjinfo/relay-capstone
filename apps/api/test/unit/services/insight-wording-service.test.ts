import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { AiInsights } from '@relay/contract';
import type { UnitOfWork } from '@relay/db';
import { SecretIntegrityError, SecretsUnavailableError, type SecretCipher } from '@relay/engine';
import type { RouteChat } from '../../../src/lib/insight-wording.js';
import {
  createInsightWorder,
  type WordingReads,
} from '../../../src/services/insight-wording-service.js';

// REQ-599 part three, D-1744: every way the run key can't be opened keeps the template, and
// nothing in the worder can throw out of the weekly job.

const insights: AiInsights = {
  from: '2026-11-30',
  to: '2026-12-06',
  week_micros: '12340000',
  prior_week_micros: '10000000',
  change_pct: 23,
  workflows: [],
  open_anomalies: null,
  suggestions: [],
  summary: { text: 'template', source: 'template' },
};

const reads: WordingReads = {
  settings: {
    get: () =>
      Promise.resolve({
        key: 'ai_default_route',
        value: { route: 'weekly-writer' },
        version: 1,
        changed_by: 'usr_admin',
        changed_at: new Date(),
      }),
  },
  runKeys: {
    readSealed: () =>
      Promise.resolve({
        keyId: 'run:ws_default',
        generation: 1,
        mintedAt: new Date(),
        ciphertext: Buffer.from('sealed'),
      }),
  },
  secretReads: {
    key: () => Promise.resolve({ kekId: 'k1', wrappedKey: Buffer.from('wrapped') }),
  },
};

function worder(opts: {
  unwrap?: () => Promise<Buffer>;
  transaction?: UnitOfWork<WordingReads>['transaction'];
}) {
  const dataKey = Buffer.from('0123456789abcdef');
  const cipher: SecretCipher = {
    currentKekId: 'k1',
    newKey: () => Promise.reject(new Error('unused')),
    unwrap: opts.unwrap ?? (() => Promise.resolve(dataKey)),
    rewrap: () => Promise.reject(new Error('unused')),
    seal: () => Buffer.alloc(0),
    open: () => 'prk_key',
  };
  const chatCalls: string[] = [];
  const chat: RouteChat = {
    complete: ({ route }) => {
      chatCalls.push(route);
      return Promise.resolve('AI spend was $12.34.');
    },
  };
  const uow: UnitOfWork<WordingReads> = {
    transaction: opts.transaction ?? ((fn) => fn(reads)),
  };
  const w = createInsightWorder({
    uow,
    cipher,
    chat,
    workspaceId: 'ws_default',
    log: pino({ level: 'silent' }),
  });
  return { w, chatCalls, dataKey };
}

describe('insight worder (REQ-599 part three)', () => {
  it('REQ-599: words through the route and zeroes the data key after opening the run key', async () => {
    const { w, chatCalls, dataKey } = worder({});
    expect(await w.word(insights)).toEqual({
      kind: 'worded',
      text: 'AI spend was $12.34.',
      route: 'weekly-writer',
    });
    expect(chatCalls).toEqual(['weekly-writer']);
    expect(dataKey.every((b) => b === 0)).toBe(true);
  });

  it('REQ-599: keeps the template when the key store is down, the key does not open, or anything else fails', async () => {
    const cases: [Parameters<typeof worder>[0], string][] = [
      [{ unwrap: () => Promise.reject(new SecretsUnavailableError('kms')) }, 'secrets_unavailable'],
      [{ unwrap: () => Promise.reject(new SecretIntegrityError('tag')) }, 'run_key_unreadable'],
      [{ unwrap: () => Promise.reject(new TypeError('kms client')) }, 'error:TypeError'],
      [{ transaction: () => Promise.reject(new Error('db down')) }, 'error:Error'],
    ];
    for (const [opts, reason] of cases) {
      const { w, chatCalls } = worder(opts);
      expect(await w.word(insights), reason).toEqual({ kind: 'template', reason });
      expect(chatCalls).toEqual([]);
    }
  });
});

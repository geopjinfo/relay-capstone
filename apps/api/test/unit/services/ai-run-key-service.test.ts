import { Writable } from 'node:stream';
import { createLocalSecretCipher } from '@relay/clients';
import { RUN_KEY_SEAL_NAME } from '@relay/contract';
import type {
  AiRunKeyRepository,
  AuditRepository,
  NewAuditEvent,
  SecretRepository,
  UnitOfWork,
  WorkspaceKey,
} from '@relay/db';
import { SecretsUnavailableError } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { GatewayAdmin, RunKeyAnswer } from '../../../src/adapters/gateway-admin-client.js';
import {
  createAiRunKeyService,
  type RunKeyRepositories,
} from '../../../src/services/ai-run-key-service.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const WS = 'ws_default';
const KEY = `prk_${'a'.repeat(43)}`;
const MINTED: RunKeyAnswer = { kind: 'ok', keyId: `run:${WS}`, key: KEY };

/** One workspace's row, as the repository keeps it; the lease is a flag, not a clock. */
function memoryRunKeys() {
  const row: {
    keyId: string | null;
    ciphertext: Buffer | null;
    generation: number;
    mintedAt: Date | null;
    owner: string | null;
  } = { keyId: null, ciphertext: null, generation: 0, mintedAt: null, owner: null };
  const repo: AiRunKeyRepository = {
    claim(owner) {
      if (row.owner !== null) return Promise.resolve(false);
      row.owner = owner;
      return Promise.resolve(true);
    },
    nextGeneration: (owner) => Promise.resolve(row.owner === owner ? row.generation + 1 : null),
    store(owner, keyId, ciphertext, generation) {
      if (row.owner !== owner || generation !== row.generation + 1) return Promise.resolve(null);
      Object.assign(row, { keyId, ciphertext, generation, mintedAt: new Date(), owner: null });
      return Promise.resolve({ keyId, generation, mintedAt: row.mintedAt ?? new Date() });
    },
    release(owner) {
      if (row.owner === owner) row.owner = null;
      return Promise.resolve();
    },
    read: () =>
      Promise.resolve(
        row.keyId === null || row.mintedAt === null
          ? null
          : { keyId: row.keyId, generation: row.generation, mintedAt: row.mintedAt },
      ),
    readSealed: () => Promise.resolve(null),
  };
  return { row, repo };
}

function harness(
  answers: RunKeyAnswer[],
  opts: { secretsDown?: boolean; secretsDownAfterClaim?: boolean } = {},
) {
  let locks = 0;
  const cipher = createLocalSecretCipher(Buffer.alloc(32, 7));
  const runKeys = memoryRunKeys();
  let stored: WorkspaceKey | null = null;
  const secrets: RunKeyRepositories['secrets'] = {
    lockKey: () => {
      locks += 1;
      return opts.secretsDown === true || (opts.secretsDownAfterClaim === true && locks > 1)
        ? Promise.reject(new SecretsUnavailableError('kek missing'))
        : Promise.resolve(stored);
    },
    createKey(key) {
      stored ??= key;
      return Promise.resolve(stored);
    },
    rewrapKey: () => Promise.resolve(),
    orgId: () => Promise.resolve('org_default'),
  } satisfies Pick<SecretRepository, 'lockKey' | 'createKey' | 'rewrapKey' | 'orgId'>;
  const rows: NewAuditEvent[] = [];
  const audit: AuditRepository = {
    append(e) {
      rows.push(e);
      return Promise.resolve();
    },
  };
  const uow: UnitOfWork<RunKeyRepositories> = {
    transaction: (fn) => fn({ runKeys: runKeys.repo, secrets, audit }),
  };
  const lines: string[] = [];
  const logger = pino(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );
  const queue = [...answers];
  const mintRunKey = vi.fn<GatewayAdmin['mintRunKey']>(() =>
    Promise.resolve(queue.shift() ?? { kind: 'unavailable', reason: 'no_answer' }),
  );
  let n = 0;
  const service = createAiRunKeyService({
    gateway: { mintRunKey },
    uow: () => uow,
    cipher,
    leaseSeconds: 90,
    newOwner: () => `owner-${String((n += 1))}`,
    logger,
  });
  return { service, runKeys, rows, lines, mintRunKey, cipher, workspaceKey: () => stored };
}

describe('ai run key service (REQ-416 part two)', () => {
  it('REQ-416: a mint seals the gateway key under the workspace key, bound to its generation, and audits the id only', async () => {
    const h = harness([MINTED]);
    expect((await h.service.get(WS)).ok).toBe(false);
    const res = await h.service.mint(WS, SOURCE);
    expect(res).toEqual({
      ok: true,
      value: { keyId: `run:${WS}`, generation: 1, mintedAt: res.ok ? res.value.mintedAt : '' },
    });
    const sealed = h.runKeys.row.ciphertext;
    const wrapped = h.workspaceKey();
    if (sealed === null || wrapped === null) throw new Error('nothing stored');
    expect(sealed.includes(Buffer.from(KEY))).toBe(false);
    const dataKey = await h.cipher.unwrap(WS, wrapped);
    expect(
      h.cipher.open(dataKey, { workspaceId: WS, name: RUN_KEY_SEAL_NAME, version: 1 }, sealed),
    ).toBe(KEY);
    // Bound to its generation: the same bytes don't open as another one.
    expect(() =>
      h.cipher.open(dataKey, { workspaceId: WS, name: RUN_KEY_SEAL_NAME, version: 2 }, sealed),
    ).toThrow();
    expect(h.rows).toEqual([
      expect.objectContaining({
        area: 'platform',
        action: 'ai_run_key_minted',
        targetType: 'ai_run_key',
        targetId: `run:${WS}`,
      }),
    ]);
    // The first mint made the workspace key, and its row says so.
    expect(h.rows[0]?.summary).toMatchObject({
      generation: 1,
      workspace_key: { change: 'created' },
    });
    expect(JSON.stringify(h.rows)).not.toContain(KEY);
    expect(h.lines.join('')).not.toContain(KEY);
    expect(await h.service.get(WS)).toMatchObject({ ok: true, value: { generation: 1 } });
  });

  it('REQ-416: a mint while another holds the lease is a 409 and never calls the gateway', async () => {
    const h = harness([MINTED]);
    h.runKeys.row.owner = 'someone-else';
    const res = await h.service.mint(WS, SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'run_key_mint_in_progress' } });
    expect(h.mintRunKey).not.toHaveBeenCalled();
  });

  it('REQ-416: a taken id is a 409, a lost answer a logged 500, and both give the lease back', async () => {
    const h = harness([{ kind: 'taken' }, { kind: 'unavailable', reason: 'timeout' }, MINTED]);
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'run_key_taken' },
    });
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error', message: 'Internal error' },
    });
    expect(h.lines.join('')).toContain('ai run key mint outcome unknown');
    expect(h.runKeys.row.owner).toBeNull();
    expect(h.rows).toEqual([]);
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({ ok: true, value: { generation: 1 } });
  });

  it('REQ-416: with the workspace key out of reach nothing is minted at the gateway', async () => {
    const h = harness([MINTED], { secretsDown: true });
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'secrets_unavailable' },
    });
    expect(h.mintRunKey).not.toHaveBeenCalled();
  });

  it('REQ-416: a mint that lost its lease while the gateway answered stores nothing and logs it', async () => {
    const h = harness([MINTED]);
    h.mintRunKey.mockImplementationOnce(() => {
      h.runKeys.row.owner = 'took-over';
      return Promise.resolve(MINTED);
    });
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    expect(h.runKeys.row.ciphertext).toBeNull();
    expect(h.runKeys.row.owner).toBe('took-over');
    expect(h.lines.join('')).toContain('ai run key minted unstored');
    expect(h.rows).toEqual([]);
  });
  it('REQ-416: a store that loses the workspace key after the gateway answered is a logged 500 that gives the lease back', async () => {
    const h = harness([MINTED, MINTED], { secretsDownAfterClaim: true });
    // The claim's lock is the first and passes; the store's, after the gateway answered, fails.
    const res = await h.service.mint(WS, SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    expect(h.mintRunKey).toHaveBeenCalledTimes(1);
    expect(h.lines.join('')).toContain('ai run key minted unstored');
    expect(h.runKeys.row.owner).toBeNull();
    expect(h.rows).toEqual([]);
  });

  it('REQ-416: a gateway that refused the request is logged as refused, not as an unknown outcome', async () => {
    const h = harness([{ kind: 'unavailable', reason: 'status_400' }]);
    expect(await h.service.mint(WS, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
    const log = h.lines.join('');
    expect(log).toContain('ai run key mint refused');
    expect(log).not.toContain('outcome unknown');
    expect(h.runKeys.row.owner).toBeNull();
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createLocalSecretCipher, kekId } from '@relay/clients';
import {
  createAuditRepository,
  createDb,
  createPool,
  createSecretRepository,
  createUnitOfWork,
  createWorkspaceKeyRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { SecretsUnavailableError } from '@relay/engine';
import { rewrapWorkspaceKeys } from '../../../src/services/secret-rewrap-service.js';
import { workspaceDataKey } from '../../../src/services/workspace-key.js';
import { AUTH, startApi } from '../../support/api-harness.js';

// REQ-763 part two: an org can have its own KEK. Its workspaces' data keys are wrapped under it,
// one org's keys rotate on their own, and taking the org's KEK away leaves only that org's
// secrets unreadable.

const KEK = Buffer.alloc(32, 3);
const ORG_KEK = Buffer.alloc(32, 8);
const ORG_KEK_NEXT = Buffer.alloc(32, 9);
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const dir = mkdtempSync(join(tmpdir(), 'org-keks-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function orgFile(name: string, entries: Record<string, { current: Buffer; previous?: Buffer[] }>) {
  const path = join(dir, name);
  const json: Record<string, unknown> = {};
  for (const [org, k] of Object.entries(entries))
    json[org] = {
      current: k.current.toString('base64'),
      previous: (k.previous ?? []).map((p) => p.toString('base64')),
    };
  writeFileSync(path, JSON.stringify(json));
  return path;
}

const env = (extra: Record<string, string> = {}) => ({
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK.toString('base64'),
  ...extra,
});

describe('per-org KEKs', () => {
  it('REQ-763: an org with its own KEK wraps its keys under it, rotates alone, and loses only its own secrets without it', async () => {
    const h = await startApi({
      env: env({
        RELAY_SECRETS_ORG_KEKS_FILE: orgFile('one.json', {
          [DEFAULT_ORG_ID]: { current: ORG_KEK },
        }),
      }),
    });
    try {
      const put = (value: string) =>
        h.app.inject({
          method: 'PUT',
          url: '/secrets/ORG_TOKEN',
          headers: JSON_AUTH,
          payload: JSON.stringify({ value }),
        });
      expect((await put('first')).statusCode).toBe(201);
      const keyOf = async (ws: string) =>
        (
          await h.tdb.pool.query<{ kek_id: string }>(
            'SELECT kek_id FROM workspace_keys WHERE workspace_id = $1',
            [ws],
          )
        ).rows[0]?.kek_id;
      expect(await keyOf(DEFAULT_WORKSPACE_ID)).toBe(kekId(ORG_KEK));

      // Another org without its own KEK stays on the install's.
      await h.tdb.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_plain', 'Plain');
        INSERT INTO workspaces (id, org_id, name) VALUES ('ws_plain', 'org_plain', 'Plain')`);
      const withOrg = createLocalSecretCipher(
        KEK,
        [],
        new Map([[DEFAULT_ORG_ID, { current: ORG_KEK, previous: [] }]]),
      );
      await h.db.transaction().execute(async (trx) => {
        (
          await workspaceDataKey(
            createSecretRepository(trx, { workspaceId: 'ws_plain' }),
            withOrg,
            'ws_plain',
          )
        ).key.fill(0);
      });
      expect(await keyOf('ws_plain')).toBe(kekId(KEK));

      // One org's rotation: a new org KEK, the old one kept as previous, and --org moves only it.
      const uow = createUnitOfWork(h.db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      }));
      const rotatedInstall = Buffer.alloc(32, 5);
      const rotated = createLocalSecretCipher(
        rotatedInstall,
        [KEK],
        new Map([[DEFAULT_ORG_ID, { current: ORG_KEK_NEXT, previous: [ORG_KEK] }]]),
      );
      expect(
        await rewrapWorkspaceKeys({
          uow,
          cipher: rotated,
          orgsWithKek: [DEFAULT_ORG_ID],
          orgId: DEFAULT_ORG_ID,
        }),
      ).toEqual({ rewrapped: 1, failed: [], remaining: 0 });
      expect(await keyOf(DEFAULT_WORKSPACE_ID)).toBe(kekId(ORG_KEK_NEXT));
      // The other org wasn't asked about, even though the install KEK moved too.
      expect(await keyOf('ws_plain')).toBe(kekId(KEK));
      // An install-wide run then targets each org's own KEK: only ws_plain is left to move.
      expect(
        await rewrapWorkspaceKeys({ uow, cipher: rotated, orgsWithKek: [DEFAULT_ORG_ID] }),
      ).toEqual({ rewrapped: 1, failed: [], remaining: 0 });
      expect(await keyOf('ws_plain')).toBe(kekId(rotatedInstall));
      expect(await keyOf(DEFAULT_WORKSPACE_ID)).toBe(kekId(ORG_KEK_NEXT));

      // Without the org's KEK nothing of that org opens; the other org is untouched.
      const withoutOrg = createLocalSecretCipher(rotatedInstall);
      await h.db.transaction().execute(async (trx) => {
        await expect(
          workspaceDataKey(
            createSecretRepository(trx, { workspaceId: DEFAULT_WORKSPACE_ID }),
            withoutOrg,
            DEFAULT_WORKSPACE_ID,
          ),
        ).rejects.toBeInstanceOf(SecretsUnavailableError);
      });
      await h.db.transaction().execute(async (trx) => {
        (
          await workspaceDataKey(
            createSecretRepository(trx, { workspaceId: 'ws_plain' }),
            withoutOrg,
            'ws_plain',
          )
        ).key.fill(0);
      });
    } finally {
      await h.close();
    }
  });

  it("REQ-763: the api's own login reads its workspace's org to pick the KEK", async () => {
    const h = await startApi({ env: env() });
    const login = `relay_api_orgkek_${String(process.pid)}`;
    await h.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD 'pw' IN ROLE relay_api`);
    const url = new URL(h.tdb.url);
    url.username = login;
    url.password = 'pw';
    const pool = createPool(
      {
        connectionString: url.toString(),
        max: 1,
        applicationName: 'relay-api:org-kek',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const withOrg = createLocalSecretCipher(
        KEK,
        [],
        new Map([[DEFAULT_ORG_ID, { current: ORG_KEK, previous: [] }]]),
      );
      const uow = createUnitOfWork(
        createDb(pool),
        (ex) => ({ secrets: createSecretRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }) }),
        { workspaceId: DEFAULT_WORKSPACE_ID },
      );
      await uow.transaction(async ({ secrets }) => {
        (await workspaceDataKey(secrets, withOrg, DEFAULT_WORKSPACE_ID)).key.fill(0);
        return { ok: true };
      });
      const row = await h.tdb.pool.query<{ kek_id: string }>(
        'SELECT kek_id FROM workspace_keys WHERE workspace_id = $1',
        [DEFAULT_WORKSPACE_ID],
      );
      expect(row.rows).toEqual([{ kek_id: kekId(ORG_KEK) }]);
    } finally {
      await pool.end();
      await h.tdb.pool.query(`DROP ROLE IF EXISTS ${login}`);
      await h.close();
    }
  });

  it('REQ-763: a bad org KEK file stops the api at boot, naming the org and never a key', async () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ [DEFAULT_ORG_ID]: { current: 'short' } }));
    await expect(startApi({ env: env({ RELAY_SECRETS_ORG_KEKS_FILE: bad }) })).rejects.toThrow(
      /RELAY_SECRETS_ORG_KEKS_FILE org_default current/,
    );
    const shared = orgFile('shared.json', { [DEFAULT_ORG_ID]: { current: KEK } });
    await expect(startApi({ env: env({ RELAY_SECRETS_ORG_KEKS_FILE: shared }) })).rejects.toThrow(
      /reuses the install's KEK/,
    );
  });
});

import { describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createWorkspaceKeyRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { shredOrgKeys, UnknownOrgError } from '../../../src/services/key-shred-service.js';
import { sign } from '../../../src/lib/standard-webhooks.js';
import { AUTH, startApi } from '../../support/api-harness.js';

// REQ-763 part one: the operator's shred of an org, end to end through the secrets API.

const KEK = Buffer.alloc(32, 7);
const HOOK_SECRET = 'relay-hook-secret';
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };

describe('org key shred', () => {
  it('REQ-763: a shred destroys the key, records it in the workspace, and the api refuses every secret write after', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
    });
    try {
      const put = (value: string) =>
        h.app.inject({
          method: 'PUT',
          url: '/secrets/SHRED_ME',
          headers: JSON_AUTH,
          payload: JSON.stringify({ value }),
        });
      expect((await put('before')).statusCode).toBe(201);
      // A signed webhook, so the unlocked key read behind signature checks is covered too.
      const signingKey = Buffer.alloc(32, 21);
      const putSigning = await h.app.inject({
        method: 'PUT',
        url: '/secrets/HOOK_SIGNING',
        headers: JSON_AUTH,
        payload: JSON.stringify({ value: `whsec_${signingKey.toString('base64')}` }),
      });
      expect(putSigning.statusCode).toBe(201);
      const def = {
        id: 'wf_shred_signed',
        name: 'Signed hook',
        trigger: { type: 'webhook', secret: HOOK_SECRET, signing_secret: 'HOOK_SIGNING' },
        entry: 'say',
        limits: { max_steps: 5 },
        nodes: [
          {
            id: 'say',
            type: 'notify',
            params: { channel: 'chat', to: '#ops', message: 'hook' },
            next: null,
          },
        ],
      };
      const created = await h.app.inject({
        method: 'POST',
        url: '/workflows',
        headers: JSON_AUTH,
        payload: JSON.stringify(def),
      });
      expect(created.statusCode, created.body).toBe(201);
      const published = await h.app.inject({
        method: 'POST',
        url: `/workflows/${def.id}/publish`,
        headers: AUTH,
      });
      expect(published.statusCode, published.body).toBe(200);
      const hook = () => {
        const raw = '{"n":1}';
        const id = `msg_${String(Math.random()).slice(2)}`;
        const ts = String(Math.floor(Date.now() / 1000));
        return h.app.inject({
          method: 'POST',
          url: `/hooks/${def.id}`,
          headers: {
            'content-type': 'application/json',
            'x-relay-secret': HOOK_SECRET,
            'webhook-id': id,
            'webhook-timestamp': ts,
            'webhook-signature': `v1,${sign(signingKey, id, ts, raw)}`,
          },
          payload: raw,
        });
      };
      expect((await hook()).statusCode).toBe(202);
      const uow = createUnitOfWork(h.db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      }));
      // A mistyped org id fails rather than shredding nothing and reporting success.
      await expect(shredOrgKeys({ uow, orgId: 'org_typo' })).rejects.toBeInstanceOf(
        UnknownOrgError,
      );
      expect(await shredOrgKeys({ uow, orgId: DEFAULT_ORG_ID })).toEqual([DEFAULT_WORKSPACE_ID]);
      expect(await shredOrgKeys({ uow, orgId: DEFAULT_ORG_ID })).toEqual([]);
      const audit = await h.tdb.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE action = 'key_shredded' AND channel = 'cli' AND workspace_id = $1 AND target_id = $1
            AND summary = $2::jsonb`,
        [DEFAULT_WORKSPACE_ID, JSON.stringify({ org_id: DEFAULT_ORG_ID })],
      );
      expect(audit.rows).toEqual([{ n: 1 }]);
      // A write can't give the workspace a new key: it answers like a missing key service.
      const after = await put('after');
      expect(after.statusCode, after.body).toBe(503);
      expect(ErrorBody.parse(JSON.parse(after.body)).error.code).toBe('secrets_unavailable');
      // A signed hook can't be verified any more, and says why rather than failing as a fault.
      const signed = await hook();
      expect(signed.statusCode, signed.body).toBe(503);
      expect(ErrorBody.parse(JSON.parse(signed.body)).error.code).toBe('secrets_unavailable');
      const stored = await h.tdb.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM secrets WHERE name = 'SHRED_ME'`,
      );
      expect(stored.rows).toEqual([{ n: 1 }]);
    } finally {
      await h.close();
    }
  });
});

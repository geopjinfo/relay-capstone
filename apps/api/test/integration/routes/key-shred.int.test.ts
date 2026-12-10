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
import { AUTH, startApi } from '../../support/api-harness.js';

// REQ-763 part one: the operator's shred of an org, end to end through the secrets API.

const KEK = Buffer.alloc(32, 7);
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
      const stored = await h.tdb.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM secrets WHERE name = 'SHRED_ME'`,
      );
      expect(stored.rows).toEqual([{ n: 1 }]);
    } finally {
      await h.close();
    }
  });
});

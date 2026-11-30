import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export interface TriggerKeyClaim {
  readonly workflowId: string;
  readonly key: string;
  /** SHA-256 of the request body, canonical JSON (REQ-229). */
  readonly requestSha256: Buffer;
  /** The run this request will start if it wins the key. */
  readonly runId: string;
  /** A key older than this is free again, and the claim re-points it. */
  readonly windowSeconds: number;
}

export type TriggerKeyOutcome =
  /** This transaction holds the key until it commits or rolls back; insert the run next. */
  | { readonly kind: 'claimed' }
  /** A live key from an earlier, committed request. */
  | { readonly kind: 'existing'; readonly runId: string; readonly requestSha256: Buffer };

export interface TriggerKeyRepository {
  /**
   * Inserts the key, or takes over one older than the window. A concurrent claim of the same key
   * waits on the first one's row until it commits or rolls back, then sees its result, so two
   * requests with one key can't both start a run.
   */
  claim(claim: TriggerKeyClaim): Promise<TriggerKeyOutcome>;
}

/** The api's only store for trigger keys; always scoped, since only the api uses it. */
export function createTriggerKeyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): TriggerKeyRepository {
  const ws = scope.workspaceId;
  return {
    async claim(c) {
      const claimed = await db
        .insertInto('trigger_idempotency_keys')
        .values({
          workspace_id: ws,
          workflow_id: c.workflowId,
          idempotency_key: c.key,
          request_sha256: c.requestSha256,
          run_id: c.runId,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'workflow_id', 'idempotency_key'])
            .doUpdateSet({
              request_sha256: (eb) => eb.ref('excluded.request_sha256'),
              run_id: (eb) => eb.ref('excluded.run_id'),
              created_at: sql`now()`,
            })
            .where(
              'trigger_idempotency_keys.created_at',
              '<=',
              sql<Date>`now() - make_interval(secs => ${c.windowSeconds})`,
            ),
        )
        .returning('run_id')
        .executeTakeFirst();
      if (claimed !== undefined) return { kind: 'claimed' };
      // A new statement, so READ COMMITTED sees the row the conflict waited on.
      const row = await db
        .selectFrom('trigger_idempotency_keys')
        .select(['run_id', 'request_sha256'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', c.workflowId)
        .where('idempotency_key', '=', c.key)
        .executeTakeFirstOrThrow();
      return { kind: 'existing', runId: row.run_id, requestSha256: row.request_sha256 };
    },
  };
}

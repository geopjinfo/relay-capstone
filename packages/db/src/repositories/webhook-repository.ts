import { sql, type Kysely, type Selectable } from 'kysely';
import type { Database, WebhookDeliveriesTable, WebhookEndpointsTable } from '../schema/tables.js';
import { setWorkspace } from '../datasource/workspace-session.js';
import type { WorkspaceScope } from './tenancy.js';

/** Matches the contract's `TEST_EVENT_TYPE`; the db package doesn't import the contract. */
export const TEST_EVENT_TYPE = 'notification.test';

export type WebhookEndpointKind = 'standard' | 'slack' | 'teams' | 'email' | 'teams_bot';

export interface WebhookEndpointRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: WebhookEndpointKind;
  readonly url: string;
  readonly description: string;
  readonly eventTypes: readonly string[];
  readonly workflowId: string | null;
  readonly secretVersion: number;
  readonly secretCiphertext: Buffer;
  readonly disabledAt: Date | null;
  readonly disabledReason: 'manual' | 'failing' | null;
  readonly failingSince: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface NewWebhookEndpoint {
  readonly id: string;
  readonly kind: WebhookEndpointKind;
  readonly url: string;
  readonly description: string;
  readonly eventTypes: readonly string[];
  readonly workflowId: string | null;
  readonly secretCiphertext: Buffer;
  readonly createdByUserId: string | null;
}

export interface WebhookEndpointPatch {
  readonly url?: string;
  readonly description?: string;
  readonly eventTypes?: readonly string[];
  readonly workflowId?: string | null;
  /** True clears any disable (and the failure streak); false disables by hand. */
  readonly enabled?: boolean;
  /** A rotation: the new version's ciphertext, sealed for `secretVersion`. */
  readonly secret?: { readonly version: number; readonly ciphertext: Buffer };
}

export type WebhookDeliveryState = 'pending' | 'succeeded' | 'dead';

export interface WebhookDeliveryRecord {
  readonly id: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly state: WebhookDeliveryState;
  readonly attempts: number;
  /** Null while the delivery is parked (its endpoint is disabled). */
  readonly nextAttemptAt: Date | null;
  readonly lastAttemptAt: Date | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
}

export interface WebhookRepository {
  create(endpoint: NewWebhookEndpoint): Promise<WebhookEndpointRecord>;
  /** The scope's endpoints, newest first. */
  list(): Promise<readonly WebhookEndpointRecord[]>;
  get(id: string): Promise<WebhookEndpointRecord | null>;
  /** Locks the row for a read-then-write (rotation reads the version it moves on from). */
  getForUpdate(id: string): Promise<WebhookEndpointRecord | null>;
  update(id: string, patch: WebhookEndpointPatch): Promise<WebhookEndpointRecord | null>;
  /** Deletes the endpoint and its deliveries; false when it didn't exist. */
  remove(id: string): Promise<boolean>;
  /** One endpoint's deliveries, newest first. */
  deliveries(
    endpointId: string,
    opts: { readonly state?: WebhookDeliveryState; readonly limit: number },
  ): Promise<readonly WebhookDeliveryRecord[]>;
  /**
   * Makes a delivery due now again, whatever its state: a fresh run of attempts with the same id
   * and body, so a receiver that saw it already can tell. `in_flight` while a worker holds an
   * unexpired lease on it, so a send in progress is never doubled; null when it isn't this
   * endpoint's.
   */
  redeliver(
    endpointId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord | 'in_flight' | null>;
  /** The scope's endpoint count, for the per-workspace cap. */
  count(): Promise<number>;
  /** Whether the scope has this workflow, so an endpoint can't filter on one that isn't there. */
  workflowExists(workflowId: string): Promise<boolean>;
  /** Queues one test delivery for the endpoint, due now (REQ-440). */
  insertTest(delivery: Omit<DerivedDelivery, 'eventType'>): Promise<WebhookDeliveryRecord>;
}

/** Rows per delivery insert: 6 parameters each stays far under Postgres's 65,535. */
export const DELIVERY_INSERT_CHUNK = 1_000;

const ENDPOINT_COLUMNS = [
  'id',
  'workspace_id',
  'kind',
  'url',
  'description',
  'event_types',
  'workflow_id',
  'secret_version',
  'secret_ciphertext',
  'disabled_at',
  'disabled_reason',
  'failing_since',
  'created_at',
  'updated_at',
] as const;
type EndpointRow = Pick<Selectable<WebhookEndpointsTable>, (typeof ENDPOINT_COLUMNS)[number]>;

const DELIVERY_COLUMNS = [
  'id',
  'endpoint_id',
  'event_id',
  'event_type',
  'state',
  'attempts',
  'next_attempt_at',
  'last_attempt_at',
  'last_status',
  'last_error',
  'delivered_at',
  'created_at',
] as const;
type DeliveryRow = Pick<Selectable<WebhookDeliveriesTable>, (typeof DELIVERY_COLUMNS)[number]>;

const kindOf = (v: string): WebhookEndpointKind =>
  v === 'slack' || v === 'teams' || v === 'email' || v === 'teams_bot' ? v : 'standard';

const disabledReasonOf = (v: string | null): WebhookEndpointRecord['disabledReason'] =>
  v === 'manual' || v === 'failing' ? v : null;

export function toEndpoint(row: EndpointRow): WebhookEndpointRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: kindOf(row.kind),
    url: row.url,
    description: row.description,
    eventTypes: row.event_types,
    workflowId: row.workflow_id,
    secretVersion: row.secret_version,
    secretCiphertext: row.secret_ciphertext,
    disabledAt: row.disabled_at,
    disabledReason: disabledReasonOf(row.disabled_reason),
    failingSince: row.failing_since,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** pg reads `'infinity'` as the number Infinity, not a Date: a parked delivery has no due time. */
function finiteDate(v: unknown): Date | null {
  return v instanceof Date && Number.isFinite(v.getTime()) ? v : null;
}

const stateOf = (v: string): WebhookDeliveryState =>
  v === 'succeeded' || v === 'dead' ? v : 'pending';

function toDelivery(row: DeliveryRow): WebhookDeliveryRecord {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    eventId: row.event_id,
    eventType: row.event_type,
    state: stateOf(row.state),
    attempts: row.attempts,
    nextAttemptAt: finiteDate(row.next_attempt_at),
    lastAttemptAt: row.last_attempt_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    deliveredAt: row.delivered_at,
    createdAt: row.created_at,
  };
}

/** Endpoint management is a workspace's own business, so every call needs a scope. */
export function createWebhookRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): WebhookRepository {
  const ws = scope.workspaceId;
  const endpoints = () =>
    db.selectFrom('webhook_endpoints').select(ENDPOINT_COLUMNS).where('workspace_id', '=', ws);
  return {
    async create(e) {
      const row = await db
        .insertInto('webhook_endpoints')
        .values({
          id: e.id,
          workspace_id: ws,
          kind: e.kind,
          url: e.url,
          description: e.description,
          event_types: [...e.eventTypes],
          workflow_id: e.workflowId,
          secret_ciphertext: e.secretCiphertext,
          created_by_user_id: e.createdByUserId,
        })
        .returning(ENDPOINT_COLUMNS)
        .executeTakeFirstOrThrow();
      return toEndpoint(row);
    },
    async list() {
      const rows = await endpoints().orderBy('created_at', 'desc').orderBy('id', 'desc').execute();
      return rows.map(toEndpoint);
    },
    async get(id) {
      const row = await endpoints().where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toEndpoint(row);
    },
    async getForUpdate(id) {
      const row = await endpoints().where('id', '=', id).forUpdate().executeTakeFirst();
      return row === undefined ? null : toEndpoint(row);
    },
    async update(id, p) {
      const row = await db
        .updateTable('webhook_endpoints')
        .set({
          updated_at: sql<Date>`now()`,
          ...(p.url === undefined ? {} : { url: p.url }),
          ...(p.description === undefined ? {} : { description: p.description }),
          ...(p.eventTypes === undefined ? {} : { event_types: [...p.eventTypes] }),
          ...(p.workflowId === undefined ? {} : { workflow_id: p.workflowId }),
          ...(p.enabled === true
            ? { disabled_at: null, disabled_reason: null, failing_since: null }
            : {}),
          ...(p.enabled === false
            ? {
                // A disable by hand is recorded as such, even over an auto-disable.
                disabled_at: sql<Date>`coalesce(disabled_at, now())`,
                disabled_reason: 'manual',
              }
            : {}),
          ...(p.secret === undefined
            ? {}
            : { secret_version: p.secret.version, secret_ciphertext: p.secret.ciphertext }),
        })
        .where('workspace_id', '=', ws)
        .where('id', '=', id)
        .returning(ENDPOINT_COLUMNS)
        .executeTakeFirst();
      if (row === undefined) return null;
      // A disabled endpoint's pending deliveries move to the end of the due index, so claims
      // never walk them; enabling brings them back, due now.
      if (p.enabled !== undefined) {
        await db
          .updateTable('webhook_deliveries')
          .set({ next_attempt_at: p.enabled ? sql<Date>`now()` : sql<Date>`'infinity'` })
          .where('workspace_id', '=', ws)
          .where('endpoint_id', '=', id)
          .where('state', '=', 'pending')
          .where('next_attempt_at', p.enabled ? '=' : '<>', sql<Date>`'infinity'`)
          .execute();
      }
      return toEndpoint(row);
    },
    async remove(id) {
      const res = await db
        .deleteFrom('webhook_endpoints')
        .where('workspace_id', '=', ws)
        .where('id', '=', id)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
    async deliveries(endpointId, opts) {
      let q = db
        .selectFrom('webhook_deliveries')
        .select(DELIVERY_COLUMNS)
        .where('workspace_id', '=', ws)
        .where('endpoint_id', '=', endpointId);
      if (opts.state !== undefined) q = q.where('state', '=', opts.state);
      const rows = await q
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(opts.limit)
        .execute();
      return rows.map(toDelivery);
    },
    async redeliver(endpointId, deliveryId) {
      const row = await db
        .updateTable('webhook_deliveries')
        .set({
          state: 'pending',
          attempts: 0,
          redeliveries: sql<number>`redeliveries + 1`,
          next_attempt_at: sql<Date>`now()`,
          lease_owner: null,
          lease_expires_at: null,
          delivered_at: null,
        })
        .where('workspace_id', '=', ws)
        .where('endpoint_id', '=', endpointId)
        .where('id', '=', deliveryId)
        .where((eb) =>
          eb.or([
            eb('lease_expires_at', 'is', null),
            eb('lease_expires_at', '<=', sql<Date>`now()`),
          ]),
        )
        .returning(DELIVERY_COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return toDelivery(row);
      const held = await db
        .selectFrom('webhook_deliveries')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('endpoint_id', '=', endpointId)
        .where('id', '=', deliveryId)
        .executeTakeFirst();
      return held === undefined ? null : 'in_flight';
    },
    async count() {
      const row = await db
        .selectFrom('webhook_endpoints')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },
    async workflowExists(workflowId) {
      const row = await db
        .selectFrom('workflows')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('id', '=', workflowId)
        .executeTakeFirst();
      return row !== undefined;
    },
    async insertTest(d) {
      const row = await db
        .insertInto('webhook_deliveries')
        .values({
          id: d.id,
          workspace_id: ws,
          endpoint_id: d.endpointId,
          event_id: d.eventId,
          event_type: TEST_EVENT_TYPE,
          payload: JSON.stringify(d.payload),
        })
        .returning(DELIVERY_COLUMNS)
        .executeTakeFirstOrThrow();
      return toDelivery(row);
    },
  };
}

/** One delivery to derive: an endpoint, an event, and the body to send. */
export interface DerivedDelivery {
  readonly id: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly payload: unknown;
}

/** What the change feed's webhook deriver needs (REQ-237): any workspace, one at a time. */
export interface WebhookDeriveRepository {
  /** Enabled endpoints of a workspace, for the relay's matching. Sets the transaction's workspace. */
  activeEndpoints(workspaceId: string): Promise<readonly WebhookEndpointRecord[]>;
  /** Writes deliveries for the workspace last named; an (endpoint, event) pair already there is skipped. */
  insert(workspaceId: string, deliveries: readonly DerivedDelivery[]): Promise<number>;
}

export function createWebhookDeriveRepository(db: Kysely<Database>): WebhookDeriveRepository {
  return {
    async activeEndpoints(workspaceId) {
      // The api role sees one workspace per transaction setting (REQ-219); the relay serves all.
      await setWorkspace(db, workspaceId);
      const rows = await db
        .selectFrom('webhook_endpoints')
        .select(ENDPOINT_COLUMNS)
        .where('workspace_id', '=', workspaceId)
        .where('disabled_at', 'is', null)
        .execute();
      return rows.map(toEndpoint);
    },
    async insert(workspaceId, deliveries) {
      if (deliveries.length === 0) return 0;
      await setWorkspace(db, workspaceId);
      let inserted = 0;
      for (let i = 0; i < deliveries.length; i += DELIVERY_INSERT_CHUNK) {
        const res = await db
          .insertInto('webhook_deliveries')
          .values(
            deliveries.slice(i, i + DELIVERY_INSERT_CHUNK).map((d) => ({
              id: d.id,
              workspace_id: workspaceId,
              endpoint_id: d.endpointId,
              event_id: d.eventId,
              event_type: d.eventType,
              payload: JSON.stringify(d.payload),
            })),
          )
          .onConflict((oc) => oc.columns(['endpoint_id', 'event_id']).doNothing())
          .executeTakeFirst();
        inserted += Number(res.numInsertedOrUpdatedRows ?? 0n);
      }
      return inserted;
    },
  };
}

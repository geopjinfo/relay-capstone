import { sql, type Kysely } from 'kysely';
import type {
  AuditActorTypeColumn,
  AuditAreaColumn,
  AuditChannelColumn,
  AuditOutcomeColumn,
  Database,
} from '../schema/tables.js';
import { auditSealHash, sealedRowColumns, type SealedAuditRow } from './audit-repository.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** Audit list filters (REQ-215b); each one set narrows, and they combine with AND. */
export interface AuditFilter {
  /** Inclusive; RFC 3339 UTC text, kept as text so microsecond bounds aren't cut. */
  readonly from?: string;
  /** Exclusive; same format. */
  readonly to?: string;
  readonly actorType?: AuditActorTypeColumn;
  readonly actorId?: string;
  readonly area?: AuditAreaColumn;
  readonly action?: string;
  readonly targetType?: string;
  readonly targetId?: string;
  readonly channel?: AuditChannelColumn;
  readonly outcome?: AuditOutcomeColumn;
}

/** The newest-first key of a row: its time with microseconds, then its id. */
export interface AuditPageKey {
  readonly occurredAt: string;
  readonly id: string;
}

export interface AuditEventRecord {
  readonly id: string;
  /** UTC with microseconds, as the page key carries it. */
  readonly occurredAt: string;
  readonly actorType: AuditActorTypeColumn;
  readonly actorId: string | null;
  readonly channel: AuditChannelColumn;
  readonly area: AuditAreaColumn;
  readonly action: string;
  readonly targetType: string | null;
  readonly targetId: string | null;
  readonly outcome: AuditOutcomeColumn;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly requestId: string | null;
  readonly traceId: string | null;
  /** The sealer has hashed it into the workspace's chain. */
  readonly sealed: boolean;
}

export interface AuditPage {
  readonly events: readonly AuditEventRecord[];
  readonly next: AuditPageKey | null;
}

export type AuditBreak =
  'hash_mismatch' | 'count_mismatch' | 'rows_missing' | 'chain_gap' | 'unsealed_gap';

export interface AuditVerifyReport {
  readonly status: 'verified' | 'broken' | 'pending' | 'empty';
  readonly eventsChecked: number;
  readonly eventsUnsealed: number;
  readonly sealsChecked: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
  readonly broken: { readonly seq: number; readonly reason: AuditBreak } | null;
}

export interface AuditReadRepository {
  /** Newest first; `after` is the previous page's `next`. */
  page(filter: AuditFilter, limit: number, after?: AuditPageKey): Promise<AuditPage>;
  /** Newest first, at most `max` rows; `too_many` when the filter matches more. */
  export(filter: AuditFilter, max: number): Promise<readonly AuditEventRecord[] | 'too_many'>;
  /**
   * Rehashes every seal over the range's sealed events and checks each links to the one before
   * (REQ-215b); `too_many` when those seals hold more than `maxEvents` events.
   */
  verify(
    range: Pick<AuditFilter, 'from' | 'to'>,
    maxEvents: number,
  ): Promise<AuditVerifyReport | 'too_many'>;
}

const KEY_TIME = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const KEY_ID = /^[1-9][0-9]{0,18}$/;

/**
 * Checks a decoded cursor's parts, so a forged one is a 400 at the boundary instead of a cast
 * error in Postgres. The round trip through `Date` rejects 2026-02-30 and 24:00.
 */
export function toAuditPageKey(occurredAt: string, id: string): AuditPageKey | null {
  if (!KEY_TIME.test(occurredAt) || !KEY_ID.test(id)) return null;
  const ms = `${occurredAt.slice(0, 23)}Z`;
  const parsed = new Date(ms);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== ms) return null;
  if (BigInt(id) > 9_223_372_036_854_775_807n) return null;
  return { occurredAt, id };
}

const OCCURRED_KEY = sql<string>`to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The api's audit reader (REQ-215b). Row-level security already holds the api to its workspace;
 * every query also names it, so the owner's connection in a tool reads the same rows.
 */
export function createAuditReadRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): AuditReadRepository {
  const ws = scope.workspaceId;
  // The end of the sealed range: every row with a smaller tx_id is in some seal.
  const sealedEnd = sql<
    string | null
  >`(SELECT max(tx_to) FROM audit_seals WHERE workspace_id = ${ws})`;

  function filtered(f: AuditFilter, limit: number, after?: AuditPageKey) {
    let q = db
      .selectFrom('audit_events')
      .select([
        'id',
        OCCURRED_KEY.as('occurred_key'),
        'actor_type',
        'actor_id',
        'channel',
        'area',
        'action',
        'target_type',
        'target_id',
        'outcome',
        'summary',
        'request_id',
        'trace_id',
        sql<boolean>`coalesce(tx_id < ${sealedEnd}, false)`.as('sealed'),
      ])
      .where('workspace_id', '=', ws)
      // audit_events_workspace_idx serves this order, and a time bound prunes partitions.
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit);
    if (f.from !== undefined) q = q.where('occurred_at', '>=', sql<Date>`${f.from}::timestamptz`);
    if (f.to !== undefined) q = q.where('occurred_at', '<', sql<Date>`${f.to}::timestamptz`);
    if (f.actorType !== undefined) q = q.where('actor_type', '=', f.actorType);
    if (f.actorId !== undefined) q = q.where('actor_id', '=', f.actorId);
    if (f.area !== undefined) q = q.where('area', '=', f.area);
    if (f.action !== undefined) q = q.where('action', '=', f.action);
    if (f.targetType !== undefined) q = q.where('target_type', '=', f.targetType);
    if (f.targetId !== undefined) q = q.where('target_id', '=', f.targetId);
    if (f.channel !== undefined) q = q.where('channel', '=', f.channel);
    if (f.outcome !== undefined) q = q.where('outcome', '=', f.outcome);
    if (after !== undefined)
      q = q.where(
        sql<boolean>`(occurred_at, id) < (${after.occurredAt}::timestamptz, ${after.id}::bigint)`,
      );
    return q;
  }

  type Row = Awaited<ReturnType<ReturnType<typeof filtered>['execute']>>[number];
  const toRecord = (r: Row): AuditEventRecord => {
    if (!isObject(r.summary)) throw new Error(`audit event ${r.id} has a non-object summary`);
    return {
      id: r.id,
      occurredAt: r.occurred_key,
      actorType: r.actor_type,
      actorId: r.actor_id,
      channel: r.channel,
      area: r.area,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      outcome: r.outcome,
      summary: r.summary,
      requestId: r.request_id,
      traceId: r.trace_id,
      sealed: r.sealed,
    };
  };

  return {
    async page(filter, limit, after) {
      // One extra row says whether another page exists, so the last page's next is null.
      const rows = await filtered(filter, limit + 1, after).execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        events: page.map(toRecord),
        next:
          rows.length > limit && last !== undefined
            ? { occurredAt: last.occurred_key, id: last.id }
            : null,
      };
    },

    async export(filter, max) {
      const rows = await filtered(filter, max + 1).execute();
      return rows.length > max ? 'too_many' : rows.map(toRecord);
    },

    async verify(range, maxEvents) {
      const end = (
        await db
          .selectFrom('audit_seals')
          .select(sql<string | null>`max(tx_to)::text`.as('end'))
          .where('workspace_id', '=', ws)
          .executeTakeFirst()
      )?.end;
      let span = db
        .selectFrom('audit_events')
        .select([
          sql<string>`count(*)::text`.as('n'),
          sql<string>`count(*) FILTER (WHERE ${end ?? null}::xid8 IS NULL OR tx_id >= ${end ?? null}::xid8)::text`.as(
            'unsealed',
          ),
          sql<string | null>`(min(tx_id) FILTER (WHERE tx_id < ${end ?? null}::xid8))::text`.as(
            'low',
          ),
          sql<string | null>`(max(tx_id) FILTER (WHERE tx_id < ${end ?? null}::xid8))::text`.as(
            'high',
          ),
        ])
        .where('workspace_id', '=', ws);
      if (range.from !== undefined)
        span = span.where('occurred_at', '>=', sql<Date>`${range.from}::timestamptz`);
      if (range.to !== undefined)
        span = span.where('occurred_at', '<', sql<Date>`${range.to}::timestamptz`);
      const s = await span.executeTakeFirstOrThrow();
      const unsealed = Number(s.unsealed);
      const report = (
        status: AuditVerifyReport['status'],
        rest: Partial<AuditVerifyReport> = {},
      ): AuditVerifyReport => ({
        status,
        eventsChecked: 0,
        eventsUnsealed: unsealed,
        sealsChecked: 0,
        firstSeq: null,
        lastSeq: null,
        broken: null,
        ...rest,
      });
      if (Number(s.n) === 0) return report('empty');
      if (s.low === null || s.high === null) return report('pending');
      const { low, high } = s;

      // Every seal whose transaction range meets the range's sealed rows, in chain order.
      const seals = await db
        .selectFrom('audit_seals')
        .select([
          'seq',
          sql<string>`tx_from::text`.as('tx_from'),
          sql<string>`tx_to::text`.as('tx_to'),
          'event_count',
          'first_id',
          'last_id',
          'prev_hash',
          'hash',
        ])
        .where('workspace_id', '=', ws)
        .where('tx_to', '>', sql<string>`${low}::xid8`)
        .where('tx_from', '<=', sql<string>`${high}::xid8`)
        .orderBy('seq')
        .execute();
      if (seals.reduce((n, x) => n + x.event_count, 0) > maxEvents) return 'too_many';
      const first = seals[0];
      // Rows below the first seal over them sit in a hole: name the seal that should hold them.
      if (first === undefined || BigInt(first.tx_from) > BigInt(low))
        return report('broken', {
          broken: { seq: Math.max(1, Number(first?.seq ?? 1) - 1), reason: 'unsealed_gap' },
        });

      // The link into the window: the seal before the first one, or nothing for seq 1.
      let prev: { readonly hash: Buffer; readonly txTo: string; readonly seq: number } | null =
        null;
      if (Number(first.seq) > 1) {
        const before = await db
          .selectFrom('audit_seals')
          .select(['hash', sql<string>`tx_to::text`.as('tx_to')])
          .where('workspace_id', '=', ws)
          .where('seq', '=', String(Number(first.seq) - 1))
          .executeTakeFirst();
        if (before === undefined)
          return report('broken', { broken: { seq: Number(first.seq), reason: 'chain_gap' } });
        prev = { hash: before.hash, txTo: before.tx_to, seq: Number(first.seq) - 1 };
      }

      let checked = 0;
      let done = 0;
      for (const seal of seals) {
        const seq = Number(seal.seq);
        const fail = (reason: AuditBreak) =>
          report('broken', {
            eventsChecked: checked,
            sealsChecked: done,
            firstSeq: Number(first.seq),
            lastSeq: seq,
            broken: { seq, reason },
          });
        // Contiguous: numbered one after another, each starting where the last one ended.
        const linked =
          prev === null
            ? seq === 1 && seal.tx_from === '0' && seal.prev_hash === null
            : seq === prev.seq + 1 &&
              seal.tx_from === prev.txTo &&
              seal.prev_hash !== null &&
              seal.prev_hash.equals(prev.hash);
        if (!linked) return fail('chain_gap');
        // Read exactly as the sealer read them, so the bytes hashed are the same.
        const list = (
          await sql<SealedAuditRow>`
            SELECT ${sealedRowColumns} FROM audit_events
             WHERE workspace_id = ${ws}
               AND tx_id >= ${seal.tx_from}::xid8 AND tx_id < ${seal.tx_to}::xid8
             ORDER BY id`.execute(db)
        ).rows;
        // Fewer rows than sealed: retention dropped a month the seal reached into, or rows were
        // deleted; the hash can't be rechecked either way. More, or other ids: rows were added.
        if (list.length < seal.event_count) return fail('rows_missing');
        if (
          list.length !== seal.event_count ||
          list[0]?.id !== seal.first_id ||
          list.at(-1)?.id !== seal.last_id
        )
          return fail('count_mismatch');
        const hash = auditSealHash(prev?.hash ?? null, list);
        if (!hash.equals(seal.hash)) return fail('hash_mismatch');
        checked += list.length;
        done += 1;
        prev = { hash: seal.hash, txTo: seal.tx_to, seq };
      }
      // The last seal must reach past the range's newest sealed row, or that row sits in a hole.
      if (prev === null || BigInt(prev.txTo) <= BigInt(high))
        return report('broken', {
          eventsChecked: checked,
          sealsChecked: done,
          firstSeq: Number(first.seq),
          lastSeq: prev?.seq ?? null,
          broken: { seq: (prev?.seq ?? Number(first.seq)) + 1, reason: 'unsealed_gap' },
        });
      return report('verified', {
        eventsChecked: checked,
        sealsChecked: done,
        firstSeq: Number(first.seq),
        lastSeq: prev.seq,
      });
    },
  };
}

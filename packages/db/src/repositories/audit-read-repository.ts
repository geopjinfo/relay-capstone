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

/** The org-wide filter (REQ-767): the workspace list's filters, plus one workspace of the org. */
export interface OrgAuditFilter extends AuditFilter {
  readonly workspaceId?: string;
}

export interface OrgAuditEventRecord extends AuditEventRecord {
  readonly workspaceId: string;
}

export interface OrgAuditPage {
  readonly events: readonly OrgAuditEventRecord[];
  readonly next: AuditPageKey | null;
}

export interface AuditMatch {
  readonly from: string;
  readonly areas: readonly AuditAreaColumn[];
  /** Empty means every outcome. */
  readonly outcomes: readonly AuditOutcomeColumn[];
  readonly orDenied: boolean;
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
  /** Leading seals whose rows retention dropped, linked but not rehashed. */
  readonly sealsRetired: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
  readonly broken: { readonly seq: number; readonly reason: AuditBreak } | null;
}

export interface AuditReadRepository {
  /** Newest first; `after` is the previous page's `next`. */
  page(filter: AuditFilter, limit: number, after?: AuditPageKey): Promise<AuditPage>;
  /**
   * Newest first since `from`, at most `limit`: events in any of `areas` with any of
   * `outcomes`, or, with `orDenied`, any denied event outside `auth` as well (REQ-600; refused
   * sign-ins have their own list).
   */
  latest(match: AuditMatch, limit: number): Promise<readonly AuditEventRecord[]>;
  /** Newest first, at most `max` rows; `too_many` when the filter matches more. */
  export(filter: AuditFilter, max: number): Promise<readonly AuditEventRecord[] | 'too_many'>;
  /**
   * The org of the scope's workspace, every workspace in it, newest first (REQ-767). Callers
   * check the actor is an org owner or admin first.
   */
  orgPage(filter: OrgAuditFilter, limit: number, after?: AuditPageKey): Promise<OrgAuditPage>;
  /**
   * The user's role in the org of the scope's workspace, or null when they aren't in it; the
   * org routes' gate (REQ-767).
   */
  orgRole(userId: string): Promise<'owner' | 'admin' | 'member' | null>;
  /** As `export`, across the org. */
  orgExport(
    filter: OrgAuditFilter,
    max: number,
  ): Promise<readonly OrgAuditEventRecord[] | 'too_many'>;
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

  async function orgRows(f: OrgAuditFilter, limit: number, after?: AuditPageKey) {
    const filter: Record<string, string> = {};
    const keys: readonly (readonly [keyof OrgAuditFilter, string])[] = [
      ['from', 'from'],
      ['to', 'to'],
      ['workspaceId', 'workspace_id'],
      ['actorType', 'actor_type'],
      ['actorId', 'actor_id'],
      ['channel', 'channel'],
      ['area', 'area'],
      ['action', 'action'],
      ['targetType', 'target_type'],
      ['targetId', 'target_id'],
      ['outcome', 'outcome'],
    ];
    for (const [key, column] of keys) {
      const v = f[key];
      if (v !== undefined) filter[column] = v;
    }
    const res = await sql<Row & { workspace_id: string }>`
      SELECT id::text AS id, ${OCCURRED_KEY} AS occurred_key, workspace_id, actor_type, actor_id,
             channel, area, action, target_type, target_id, outcome, summary, request_id,
             trace_id, sealed
        FROM relay_org_audit_page(${JSON.stringify(filter)}::jsonb,
          ${after?.occurredAt ?? null}::timestamptz, ${after?.id ?? null}::bigint, ${limit})
       ORDER BY occurred_at DESC, id DESC`.execute(db);
    return res.rows;
  }
  const toOrgRecord = (r: Row & { workspace_id: string }): OrgAuditEventRecord => ({
    ...toRecord(r),
    workspaceId: r.workspace_id,
  });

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

    async latest(match, limit) {
      if (match.areas.length === 0) return [];
      const rows = await filtered({ from: match.from }, limit)
        .where((eb) => {
          const inAreas =
            match.outcomes.length === 0
              ? eb('area', 'in', match.areas)
              : eb.and([eb('area', 'in', match.areas), eb('outcome', 'in', match.outcomes)]);
          return match.orDenied
            ? eb.or([inAreas, eb.and([eb('outcome', '=', 'denied'), eb('area', '!=', 'auth')])])
            : inAreas;
        })
        .execute();
      return rows.map(toRecord);
    },

    async export(filter, max) {
      const rows = await filtered(filter, max + 1).execute();
      return rows.length > max ? 'too_many' : rows.map(toRecord);
    },

    async orgRole(userId) {
      const row = await db
        .selectFrom('org_memberships')
        .select('role')
        .where('user_id', '=', userId)
        .where('org_id', '=', (eb) =>
          eb.selectFrom('workspaces').select('org_id').where('id', '=', ws),
        )
        .executeTakeFirst();
      return row?.role ?? null;
    },

    async orgPage(filter, limit, after) {
      const rows = await orgRows(filter, limit + 1, after);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        events: page.map(toOrgRecord),
        next:
          rows.length > limit && last !== undefined
            ? { occurredAt: last.occurred_key, id: last.id }
            : null,
      };
    },

    async orgExport(filter, max) {
      const rows = await orgRows(filter, max + 1);
      return rows.length > max ? 'too_many' : rows.map(toOrgRecord);
    },

    verify: (range, maxEvents) => verifyChain(db, ws, range, maxEvents),
  };
}

/** How long after its newest row a seal may be written; bounds which seals a range can touch. */
const SEAL_LAG = '1 day';

/** The lower bound of the oldest monthly partition still attached, or null if none is. */
async function oldestKeptMonth(db: Kysely<Database>): Promise<string | null> {
  const res = await sql<{ name: string | null }>`
    SELECT min(c.relname) AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'audit_events'::regclass
       AND c.relname ~ '^audit_events_y[0-9]{4}m[0-9]{2}$'`.execute(db);
  const m = /^audit_events_y(\d{4})m(\d{2})$/.exec(res.rows[0]?.name ?? '');
  return m === null ? null : `${m[1] ?? ''}-${m[2] ?? ''}-01T00:00:00Z`;
}

/**
 * The chain check (REQ-215b, D-296). The seals a range touches are those over its sealed rows'
 * transactions, and those written while it ran (so a seal whose rows were all deleted still
 * shows); with no range, every seal. Each is linked to the one before, then its rows, read in
 * one query the way the sealer read them, are rehashed. Leading seals that lost their oldest rows
 * to retention (written before a day into the oldest kept month, once an older month existed)
 * are counted as retired, not broken.
 */
async function verifyChain(
  db: Kysely<Database>,
  ws: string,
  range: Pick<AuditFilter, 'from' | 'to'>,
  maxEvents: number,
): Promise<AuditVerifyReport | 'too_many'> {
  const endRow = await db
    .selectFrom('audit_seals')
    .select(sql<string | null>`max(tx_to)::text`.as('end'))
    .where('workspace_id', '=', ws)
    .executeTakeFirst();
  const end = endRow?.end ?? null;
  let span = db
    .selectFrom('audit_events')
    .select([
      sql<string>`count(*)::text`.as('n'),
      sql<string>`count(*) FILTER (WHERE ${end}::xid8 IS NULL OR tx_id >= ${end}::xid8)::text`.as(
        'unsealed',
      ),
      sql<string | null>`(min(tx_id) FILTER (WHERE tx_id < ${end}::xid8))::text`.as('low'),
      sql<string | null>`(max(tx_id) FILTER (WHERE tx_id < ${end}::xid8))::text`.as('high'),
    ])
    .where('workspace_id', '=', ws);
  if (range.from !== undefined)
    span = span.where('occurred_at', '>=', sql<Date>`${range.from}::timestamptz`);
  if (range.to !== undefined)
    span = span.where('occurred_at', '<', sql<Date>`${range.to}::timestamptz`);
  const s = await span.executeTakeFirstOrThrow();
  const { low, high } = s;
  const report = (
    status: AuditVerifyReport['status'],
    rest: Partial<AuditVerifyReport> = {},
  ): AuditVerifyReport => ({
    status,
    eventsChecked: 0,
    eventsUnsealed: Number(s.unsealed),
    sealsChecked: 0,
    sealsRetired: 0,
    firstSeq: null,
    lastSeq: null,
    broken: null,
    ...rest,
  });

  const touched = sql<boolean>`(
    (${low}::xid8 IS NOT NULL AND tx_to > ${low}::xid8 AND tx_from <= ${high}::xid8)
    OR (sealed_at >= coalesce(${range.from ?? null}::timestamptz, '-infinity')
        AND sealed_at < coalesce(${range.to ?? null}::timestamptz + ${SEAL_LAG}::interval, 'infinity')))`;
  const bounds = await db
    .selectFrom('audit_seals')
    .select([
      sql<string | null>`min(seq)::text`.as('a'),
      sql<string | null>`max(seq)::text`.as('b'),
    ])
    .where('workspace_id', '=', ws)
    .where(touched)
    .executeTakeFirstOrThrow();
  if (bounds.a === null || bounds.b === null) {
    if (Number(s.n) === 0) return report('empty');
    if (low === null) return report('pending');
    return report('broken', { broken: { seq: 1, reason: 'unsealed_gap' } });
  }
  const a = Number(bounds.a);
  // Retention can only have taken rows if a month older than the oldest kept one existed, which
  // a seal written before that month shows. Without one, nothing is retired: on the first day of
  // a database's first month every seal is "before a day into the oldest kept month".
  const oldest = await oldestKeptMonth(db);
  const monthDropped =
    oldest !== null &&
    (await db
      .selectFrom('audit_seals')
      .select('seq')
      .where('workspace_id', '=', ws)
      .where(sql<boolean>`sealed_at < ${oldest}::timestamptz`)
      .limit(1)
      .executeTakeFirst()) !== undefined;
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
      sql<boolean | null>`(sealed_at < ${oldest}::timestamptz + ${SEAL_LAG}::interval)`.as(
        'before_kept',
      ),
    ])
    .where('workspace_id', '=', ws)
    .where('seq', '>=', bounds.a)
    .where('seq', '<=', bounds.b)
    .orderBy('seq')
    .execute();
  if (seals.reduce((n, x) => n + x.event_count, 0) > maxEvents) return 'too_many';
  const first = seals[0];
  const last = seals.at(-1);
  if (first === undefined || last === undefined) return report('empty');

  // The link into the window: the seal before the first one, or nothing for seq 1.
  let prev: { readonly hash: Buffer; readonly txTo: string; readonly seq: number } | null = null;
  if (a > 1) {
    const before = await db
      .selectFrom('audit_seals')
      .select(['hash', sql<string>`tx_to::text`.as('tx_to')])
      .where('workspace_id', '=', ws)
      .where('seq', '=', String(a - 1))
      .executeTakeFirst();
    if (before === undefined)
      return report('broken', { broken: { seq: a - 1, reason: 'chain_gap' } });
    prev = { hash: before.hash, txTo: before.tx_to, seq: a - 1 };
  }

  // Every row of the window's seals in one read, as the sealer read them, then split by seal.
  const rows = (
    await sql<SealedAuditRow>`
      SELECT ${sealedRowColumns} FROM audit_events
       WHERE workspace_id = ${ws}
         AND tx_id >= ${first.tx_from}::xid8 AND tx_id < ${last.tx_to}::xid8
       ORDER BY id`.execute(db)
  ).rows;
  const starts = seals.map((x) => BigInt(x.tx_from));
  const buckets: SealedAuditRow[][] = seals.map(() => []);
  for (const r of rows) {
    const tx = BigInt(r.tx_id);
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0n) <= tx) lo = mid;
      else hi = mid - 1;
    }
    const seal = seals[lo];
    if (seal !== undefined && tx < BigInt(seal.tx_to)) buckets[lo]?.push(r);
  }

  let checked = 0;
  let done = 0;
  let retired = 0;
  for (const [k, seal] of seals.entries()) {
    const seq = Number(seal.seq);
    const fail = (reason: AuditBreak, at = seq) =>
      report('broken', {
        eventsChecked: checked,
        sealsChecked: done,
        sealsRetired: retired,
        firstSeq: Number(first.seq),
        lastSeq: seq,
        broken: { seq: at, reason },
      });
    // Contiguous: numbered one after another, each starting where the last one ended.
    if (prev !== null && seq !== prev.seq + 1) return fail('chain_gap', prev.seq + 1);
    const linked =
      prev === null
        ? seq === 1 && seal.tx_from === '0' && seal.prev_hash === null
        : seal.tx_from === prev.txTo && seal.prev_hash !== null && seal.prev_hash.equals(prev.hash);
    if (!linked) return fail('chain_gap');
    const list = buckets[k] ?? [];
    if (list.length < seal.event_count) {
      // Retention drops whole months, so a seal written before the oldest kept month (plus the
      // sealer's lag) may have lost rows to it. Only a leading run of seals can be like that,
      // only once a month was dropped, and only from its oldest rows: its first row is gone.
      const retiredEdge =
        done === 0 && seal.before_kept === true && monthDropped && list[0]?.id !== seal.first_id;
      if (!retiredEdge) return fail('rows_missing');
      retired += 1;
      prev = { hash: seal.hash, txTo: seal.tx_to, seq };
      continue;
    }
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
  // The range's sealed rows must sit inside the window, or some of them are in a hole.
  if (
    low !== null &&
    high !== null &&
    (BigInt(low) < BigInt(first.tx_from) || BigInt(high) >= BigInt(last.tx_to))
  )
    return report('broken', {
      eventsChecked: checked,
      sealsChecked: done,
      sealsRetired: retired,
      firstSeq: Number(first.seq),
      lastSeq: Number(last.seq),
      broken: { seq: Number(last.seq) + 1, reason: 'unsealed_gap' },
    });
  return report('verified', {
    eventsChecked: checked,
    sealsChecked: done,
    sealsRetired: retired,
    firstSeq: Number(first.seq),
    lastSeq: Number(last.seq),
  });
}

import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** Digests one list read returns: about a quarter of weekly digests. */
export const MAX_INSIGHT_DIGESTS = 12;

export interface NewAiInsightDigest {
  readonly id: string;
  /** The week's Monday, `YYYY-MM-DD`, UTC. */
  readonly weekFrom: string;
  /** The insights as the api answers them; stored as given and read back through its schema. */
  readonly insights: Readonly<Record<string, unknown>>;
}

export interface AiInsightDigest {
  readonly id: string;
  /** Digits, unique: what a delivery's event id is made from. */
  readonly seq: string;
  readonly workspaceId: string;
  readonly weekFrom: string;
  /** The week's Sunday, included. */
  readonly weekTo: string;
  readonly insights: unknown;
  readonly createdAt: Date;
}

/** Weekly AI spend digests (REQ-599 part two): stored once a week, never changed. */
export interface AiInsightDigestRepository {
  /** Whether the workspace already has the digest for the week starting on this Monday. */
  has(weekFrom: string): Promise<boolean>;
  /** Stores the digest; null when the week already had one, so only one caller sends it. */
  store(digest: NewAiInsightDigest): Promise<AiInsightDigest | null>;
  /** The newest weeks first; at most `limit`. */
  list(limit: number): Promise<readonly AiInsightDigest[]>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function checkMonday(day: string): void {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!DAY.test(day) || Number.isNaN(t) || new Date(t).getUTCDay() !== 1) {
    throw new DomainError('invalid_argument', `not a UTC Monday: ${day}`);
  }
}

interface DigestRow {
  id: string;
  seq: string;
  workspace_id: string;
  week_from: string;
  week_to: string;
  insights: unknown;
  created_at: Date;
}

const COLUMNS = sql`id, seq::text AS seq, workspace_id,
  to_char(week_from::timestamp, 'YYYY-MM-DD') AS week_from,
  to_char(week_to::timestamp, 'YYYY-MM-DD') AS week_to, insights, created_at`;

const toDigest = (r: DigestRow): AiInsightDigest => ({
  id: r.id,
  seq: r.seq,
  workspaceId: r.workspace_id,
  weekFrom: r.week_from,
  weekTo: r.week_to,
  insights: r.insights,
  createdAt: r.created_at,
});

export function createAiInsightDigestRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): AiInsightDigestRepository {
  const ws = scope.workspaceId;
  return {
    async has(weekFrom) {
      checkMonday(weekFrom);
      const res = await sql<{ found: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM ai_insight_digests WHERE workspace_id = ${ws} AND week_from = ${weekFrom}::date
        ) AS found`.execute(db);
      return res.rows[0]?.found === true;
    },

    async store({ id, weekFrom, insights }) {
      checkMonday(weekFrom);
      const res = await sql<DigestRow>`
        INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
        VALUES (${id}, ${ws}, ${weekFrom}::date, ${weekFrom}::date + 6, ${JSON.stringify(insights)}::jsonb)
        ON CONFLICT ON CONSTRAINT ai_insight_digests_once DO NOTHING
        RETURNING ${COLUMNS}`.execute(db);
      const row = res.rows[0];
      return row === undefined ? null : toDigest(row);
    },

    async list(limit) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_INSIGHT_DIGESTS) {
        throw new DomainError(
          'invalid_argument',
          `limit must be 1 to ${String(MAX_INSIGHT_DIGESTS)}`,
        );
      }
      const res = await sql<DigestRow>`
        SELECT ${COLUMNS} FROM ai_insight_digests
        WHERE workspace_id = ${ws}
        ORDER BY week_from DESC
        LIMIT ${limit}`.execute(db);
      return res.rows.map(toDigest);
    },
  };
}

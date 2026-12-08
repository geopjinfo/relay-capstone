import type pg from 'pg';
import { z } from 'zod';
import {
  RouteRequires,
  RouteStep,
  type RouteVersion,
} from '../provider-connection-dependencies.js';

// Bounds the list page and the aliases a workspace can name in its keys.
export const MAX_ROUTES_PER_WORKSPACE = 100;
export const MAX_VERSIONS_PER_ROUTE = 1_000;

export type AddOutcome =
  | { readonly kind: 'ok'; readonly route: RouteVersion; readonly previous: RouteVersion | null }
  | { readonly kind: 'conflict'; readonly latest: number }
  | { readonly kind: 'route_limit' }
  | { readonly kind: 'version_limit' }
  | { readonly kind: 'not_found' };

export interface RouteRepository {
  /** The latest version of each route, retired ones included, by name. */
  list(workspaceId: string): Promise<RouteVersion[]>;
  /** Every version of one route, newest first; undefined when the route was never created. */
  history(workspaceId: string, alias: string): Promise<RouteVersion[] | undefined>;
  /** One version, or the latest when none is named. */
  find(workspaceId: string, alias: string, version?: number): Promise<RouteVersion | undefined>;
  /**
   * Adds the next version. With `expectedVersion`, only when that is still the latest (0 for a
   * route that doesn't exist yet). Empty steps retire the route, which must exist; a retired
   * version keeps no requirements and no cache.
   */
  add(
    workspaceId: string,
    alias: string,
    steps: readonly RouteStep[],
    expectedVersion: number | undefined,
    requires?: RouteRequires,
    cache?: boolean,
  ): Promise<AddOutcome>;
}

const UTC = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const COLUMNS = `alias, version, chain AS steps, requires, cache, retired, ${UTC('created_at')} AS "createdAt"`;

// Stored chains were checked on the way in; parsed again so a bad row never reaches a caller.
const Row = z.object({
  alias: z.string(),
  version: z.number().int(),
  steps: z.array(RouteStep),
  requires: RouteRequires.nullable(),
  cache: z.boolean(),
  retired: z.boolean(),
  createdAt: z.string(),
});
function parse(row: unknown): RouteVersion {
  const { requires, cache, ...rest } = Row.parse(row);
  return {
    ...rest,
    ...(requires === null ? {} : { requires }),
    ...(cache ? { cache: true as const } : {}),
  };
}

// Stored only when it asks for something, so "no requirements" has one shape: null.
const stored = (requires: RouteRequires | undefined): string | null =>
  requires === undefined || Object.keys(requires).length === 0 ? null : JSON.stringify(requires);

export function createRouteRepository(pool: pg.Pool): RouteRepository {
  return {
    async list(workspaceId) {
      const res = await pool.query(
        `SELECT DISTINCT ON (alias) ${COLUMNS} FROM prism.workspace_routes
          WHERE workspace_id = $1 ORDER BY alias, version DESC LIMIT $2`,
        [workspaceId, MAX_ROUTES_PER_WORKSPACE],
      );
      return res.rows.map(parse);
    },
    async history(workspaceId, alias) {
      const res = await pool.query(
        `SELECT ${COLUMNS} FROM prism.workspace_routes
          WHERE workspace_id = $1 AND alias = $2 ORDER BY version DESC LIMIT $3`,
        [workspaceId, alias, MAX_VERSIONS_PER_ROUTE],
      );
      return res.rows.length === 0 ? undefined : res.rows.map(parse);
    },
    async find(workspaceId, alias, version) {
      const res = await pool.query(
        `SELECT ${COLUMNS} FROM prism.workspace_routes
          WHERE workspace_id = $1 AND alias = $2 AND ($3::integer IS NULL OR version = $3)
          ORDER BY version DESC LIMIT 1`,
        [workspaceId, alias, version ?? null],
      );
      const row: unknown = res.rows[0];
      return row === undefined ? undefined : parse(row);
    },
    async add(workspaceId, alias, steps, expectedVersion, requires, cache) {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        // One writer per workspace's routes at a time, so the route count and the next version
        // are read and written as one step; no row exists to lock for a new route.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `prism.workspace_routes:${workspaceId}`,
        ]);
        const latest = await client.query(
          `SELECT ${COLUMNS} FROM prism.workspace_routes
            WHERE workspace_id = $1 AND alias = $2 ORDER BY version DESC LIMIT 1`,
          [workspaceId, alias],
        );
        const row: unknown = latest.rows[0];
        const previous = row === undefined ? null : parse(row);
        const current = previous?.version ?? 0;
        let outcome: AddOutcome;
        if (expectedVersion !== undefined && expectedVersion !== current) {
          outcome = { kind: 'conflict', latest: current };
        } else if (steps.length === 0 && (previous === null || previous.retired)) {
          outcome = { kind: 'not_found' };
        } else if (current >= MAX_VERSIONS_PER_ROUTE) {
          outcome = { kind: 'version_limit' };
        } else {
          // Retired names still count: their history stays readable and a name can come back.
          const count =
            previous === null
              ? await client.query<{ n: string }>(
                  `SELECT count(DISTINCT alias) AS n FROM prism.workspace_routes WHERE workspace_id = $1`,
                  [workspaceId],
                )
              : undefined;
          if (count !== undefined && Number(count.rows[0]?.n ?? 0) >= MAX_ROUTES_PER_WORKSPACE) {
            outcome = { kind: 'route_limit' };
          } else {
            const inserted = await client.query(
              `INSERT INTO prism.workspace_routes
                 (workspace_id, alias, version, chain, requires, cache, retired)
               VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7) RETURNING ${COLUMNS}`,
              [
                workspaceId,
                alias,
                current + 1,
                JSON.stringify(steps),
                steps.length === 0 ? null : stored(requires),
                steps.length > 0 && cache === true,
                steps.length === 0,
              ],
            );
            outcome = { kind: 'ok', route: parse(inserted.rows[0]), previous };
          }
        }
        await client.query('COMMIT');
        return outcome;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
  };
}

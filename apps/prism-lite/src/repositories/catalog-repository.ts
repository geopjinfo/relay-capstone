import type pg from 'pg';
import { z } from 'zod';
import { PROVIDERS, type Target } from '../domain/aliases.js';
import type { KeyPolicy } from '../domain/keys.js';
import { hashKey } from '../domain/keys.js';
import { ALIAS_NAME, MODEL_NAME, type PackData } from '../domain/pack-data.js';
import type { Price } from '../domain/prices.js';
import type { Catalog } from '../domain/ports.js';
import { createKeyRepository } from './key-repository.js';
import { rollbackAfter } from './rollback.js';

const UPSERT_PRICE = `
INSERT INTO prism.model_prices (model, provider, input_per_million, output_per_million)
VALUES ($1, $2, $3, $4)
ON CONFLICT (model) DO UPDATE SET
  provider = EXCLUDED.provider,
  input_per_million = EXCLUDED.input_per_million,
  output_per_million = EXCLUDED.output_per_million,
  updated_at = now()
WHERE (prism.model_prices.provider, prism.model_prices.input_per_million,
  prism.model_prices.output_per_million)
  IS DISTINCT FROM (EXCLUDED.provider, EXCLUDED.input_per_million, EXCLUDED.output_per_million)`;

const LATEST_ROUTE = `
SELECT version, chain FROM prism.routes WHERE alias = $1 ORDER BY version DESC LIMIT 1`;

const ADD_ROUTE = `INSERT INTO prism.routes (alias, version, chain) VALUES ($1, $2, $3::jsonb)`;

const LATEST_ROUTES = `
SELECT DISTINCT ON (alias) alias, chain FROM prism.routes ORDER BY alias, version DESC`;

const PRICES = `
SELECT model, input_per_million::text AS input, output_per_million::text AS output
FROM prism.model_prices`;

const Chain = z
  .array(z.strictObject({ provider: z.enum(PROVIDERS), model: z.string().regex(MODEL_NAME) }))
  .min(1);
// The same names the pack allows, so no row can name an object's prototype.
const RouteRow = z.object({ alias: z.string().regex(ALIAS_NAME), chain: Chain });
const VersionRow = z.object({ version: z.number().int(), chain: Chain });
const PriceRow = z.object({
  model: z.string().regex(MODEL_NAME),
  input: z.string().regex(/^\d+$/),
  output: z.string().regex(/^\d+$/),
});

const sameChain = (a: readonly Target[], b: readonly Target[]): boolean =>
  a.length === b.length &&
  a.every((t, i) => t.provider === b[i]?.provider && t.model === b[i].model);

export interface SeedResult {
  readonly keys: number;
  readonly pricesChanged: number;
  /** `alias@version` for each route version added. */
  readonly routesAdded: readonly string[];
}

/**
 * Seeds the pack in one transaction as the migration owner: keys by hash with the showcase
 * policy, prices by model, and a new route version only where the chain changed (D-1092).
 */
export async function seedPack(
  pool: pg.Pool,
  pack: PackData,
  policy: KeyPolicy,
): Promise<SeedResult> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    // Two migrate runs at once would both try the same next version; one waits instead.
    await client.query('LOCK TABLE prism.routes IN SHARE ROW EXCLUSIVE MODE');
    let pricesChanged = 0;
    for (const [model, p] of Object.entries(pack.prices)) {
      const res = await client.query(UPSERT_PRICE, [
        model,
        p.provider,
        p.inputPerMillion.toString(),
        p.outputPerMillion.toString(),
      ]);
      pricesChanged += res.rowCount ?? 0;
    }
    const routesAdded: string[] = [];
    for (const [alias, chain] of Object.entries(pack.routes)) {
      const res = await client.query(LATEST_ROUTE, [alias]);
      const latest = res.rows[0] === undefined ? undefined : VersionRow.parse(res.rows[0]);
      if (latest !== undefined && sameChain(latest.chain, chain)) continue;
      const version = (latest?.version ?? 0) + 1;
      await client.query(ADD_ROUTE, [alias, version, JSON.stringify(chain)]);
      routesAdded.push(`${alias}@${String(version)}`);
    }
    const keys = createKeyRepository(client);
    for (const k of pack.keys) {
      await keys.upsert({
        id: k.id,
        keyHash: hashKey(k.key),
        allowedModels: k.allowedModels,
        rpmLimit: k.rpmLimit,
        monthlyBudgetMicros: k.monthlyBudgetMicros,
        policy,
      });
    }
    await client.query('COMMIT');
    return { keys: pack.keys.length, pricesChanged, routesAdded };
  } catch (err) {
    broken = await rollbackAfter(client, err);
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * The latest chain per alias and every price, or undefined when no pack was ever seeded, so the
 * gateway keeps its built-in chains. A chain model without a price stops the start (REQ-521).
 */
export async function loadCatalog(pool: pg.Pool): Promise<Catalog | undefined> {
  const client = await pool.connect();
  let routeRes: pg.QueryResult;
  let priceRes: pg.QueryResult;
  let broken: Error | undefined;
  try {
    // One snapshot, so a seed committing between the two reads can't pair new routes with old prices.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    routeRes = await client.query(LATEST_ROUTES);
    priceRes = await client.query(PRICES);
    await client.query('COMMIT');
  } catch (err) {
    broken = await rollbackAfter(client, err);
    throw err;
  } finally {
    client.release(broken);
  }
  if (routeRes.rows.length === 0) return undefined;
  const prices: Record<string, Price> = {};
  for (const row of priceRes.rows) {
    const r = PriceRow.parse(row);
    prices[r.model] = { inputPerMillion: BigInt(r.input), outputPerMillion: BigInt(r.output) };
  }
  const routes: Record<string, readonly Target[]> = {};
  for (const row of routeRes.rows) {
    const r = RouteRow.parse(row);
    for (const t of r.chain) {
      if (!Object.hasOwn(prices, t.model)) {
        throw new Error(
          `route ${r.alias} names ${t.model}, which has no price in prism.model_prices`,
        );
      }
    }
    routes[r.alias] = r.chain;
  }
  return { routes, prices };
}

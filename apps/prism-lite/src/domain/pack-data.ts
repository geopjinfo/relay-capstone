import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PROVIDERS, type Target } from './aliases.js';
import type { Price } from './prices.js';

/** The bundled pack (D-1090); PRISM_PACK_DIR may point at any folder with the same three files. */
export const BUNDLED_PACK_DIR = fileURLToPath(new URL('../../data', import.meta.url));

export const PACK_FILES = {
  pricing: 'model_pricing.json',
  keys: 'seed_keys.json',
  config: 'gateway_config.sample.json',
} as const;

const MICROS = 1_000_000;

// Dollars in the files, integer micro-dollars everywhere after (REQ-129).
const usd = z
  .number()
  .nonnegative()
  .max(1_000_000)
  .refine((v) => Math.round(v * MICROS) / MICROS === v, 'at most 6 decimal places');
const toMicros = (v: number): bigint => BigInt(Math.round(v * MICROS));

export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ALIAS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
// Relay's own demo key (migrate.ts); a pack key with this id would take it over.
const RESERVED_KEY_IDS = new Set(['demo']);

const modelName = z.string().regex(MODEL_NAME, 'not a model name');
const aliasName = z.string().regex(ALIAS_NAME, 'not an alias name');

const PricingFile = z.strictObject({
  currency: z.literal('USD'),
  unit: z.literal('per_1m_tokens'),
  models: z
    .array(
      z.strictObject({
        model: modelName,
        provider: z.enum(PROVIDERS),
        input: usd,
        output: usd,
      }),
    )
    .min(1),
});

const ConfigFile = z.strictObject({
  aliases: z
    .record(
      aliasName,
      z.strictObject({ primary: modelName, fallbacks: z.array(modelName).max(4).default([]) }),
    )
    .refine((a) => Object.keys(a).length > 0, 'needs at least one alias'),
  retry: z.strictObject({ max_retries: z.number().int().min(0).max(5) }),
});

const KeysFile = z.strictObject({
  keys: z
    .array(
      z.strictObject({
        id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'not a key id')
          .refine((id) => !RESERVED_KEY_IDS.has(id), 'is reserved for the demo key'),
        // Short literal values are allowed here only, because the demo scripts name them (D-1091).
        key: z.string().regex(/^[\x21-\x7e]{8,256}$/, '8 to 256 printable characters, no spaces'),
        allowed_models: z.array(aliasName).min(1),
        rpm_limit: z.number().int().min(1).max(100_000),
        monthly_budget_usd: usd,
      }),
    )
    .min(1),
});

export interface PackKey {
  readonly id: string;
  readonly key: string;
  readonly allowedModels: readonly string[];
  readonly rpmLimit: number;
  readonly monthlyBudgetMicros: bigint;
}

export interface PackData {
  readonly prices: Readonly<Record<string, Price & { readonly provider: string }>>;
  readonly routes: Readonly<Record<string, readonly Target[]>>;
  readonly maxRetries: number;
  readonly keys: readonly PackKey[];
}

export class PackDataError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid Prism pack data:\n  ${problems.join('\n  ')}`);
    this.name = 'PackDataError';
  }
}

function issues(file: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${file} ${i.path.join('.') || '(root)'}: ${i.message}`);
}

/** Checks the three parsed files against their schemas and each other; every problem at once. */
export function parsePackData(raw: {
  readonly pricing: unknown;
  readonly keys: unknown;
  readonly config: unknown;
}): PackData {
  const pricing = PricingFile.safeParse(raw.pricing);
  const keys = KeysFile.safeParse(raw.keys);
  const config = ConfigFile.safeParse(raw.config);
  const problems = [
    ...(pricing.success ? [] : issues(PACK_FILES.pricing, pricing.error)),
    ...(keys.success ? [] : issues(PACK_FILES.keys, keys.error)),
    ...(config.success ? [] : issues(PACK_FILES.config, config.error)),
  ];
  if (!pricing.success || !keys.success || !config.success) throw new PackDataError(problems);

  const prices: Record<string, Price & { provider: string }> = {};
  for (const [i, m] of pricing.data.models.entries()) {
    if (Object.hasOwn(prices, m.model)) {
      problems.push(`${PACK_FILES.pricing} models.${String(i)}: ${m.model} is priced twice`);
    }
    prices[m.model] = {
      provider: m.provider,
      inputPerMillion: toMicros(m.input),
      outputPerMillion: toMicros(m.output),
    };
  }

  const routes: Record<string, Target[]> = {};
  for (const [alias, a] of Object.entries(config.data.aliases)) {
    const models = [a.primary, ...a.fallbacks];
    if (new Set(models).size !== models.length) {
      problems.push(`${PACK_FILES.config} aliases.${alias}: a model appears twice in the chain`);
    }
    routes[alias] = models.flatMap((model) => {
      const price = Object.hasOwn(prices, model) ? prices[model] : undefined;
      if (price === undefined) {
        problems.push(`${PACK_FILES.config} aliases.${alias}: ${model} has no price`);
        return [];
      }
      return [{ provider: price.provider, model }];
    });
  }

  const ids = new Set<string>();
  const values = new Set<string>();
  for (const [i, k] of keys.data.keys.entries()) {
    const at = `${PACK_FILES.keys} keys.${String(i)}`;
    if (ids.has(k.id)) problems.push(`${at}: id ${k.id} is used twice`);
    // The value is never echoed, so a bad file can't leak a key into the migrate log.
    if (values.has(k.key)) problems.push(`${at}: key value is used twice`);
    ids.add(k.id);
    values.add(k.key);
    for (const m of k.allowed_models) {
      if (!Object.hasOwn(routes, m)) problems.push(`${at}: ${m} is not an alias in the config`);
    }
  }
  if (problems.length > 0) throw new PackDataError(problems);

  return {
    prices,
    routes,
    maxRetries: config.data.retry.max_retries,
    keys: keys.data.keys.map((k) => ({
      id: k.id,
      key: k.key,
      allowedModels: k.allowed_models,
      rpmLimit: k.rpm_limit,
      monthlyBudgetMicros: toMicros(k.monthly_budget_usd),
    })),
  };
}

async function readJson(dir: string, file: string): Promise<unknown> {
  const path = join(dir, file);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new PackDataError([`${file}: cannot read ${path} (${reason})`]);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    // The parser's message quotes the text, which could be a key value; say only where.
    throw new PackDataError([`${file}: not valid JSON`]);
  }
}

/** Reads and checks the pack in `dir`; every unreadable file is reported, in file order. */
export async function loadPackData(dir: string): Promise<PackData> {
  // allSettled, not all: all() rejects with whichever read fails first, which varies run to run.
  const [pricing, keys, config] = await Promise.allSettled([
    readJson(dir, PACK_FILES.pricing),
    readJson(dir, PACK_FILES.keys),
    readJson(dir, PACK_FILES.config),
  ]);
  if (
    pricing.status === 'fulfilled' &&
    keys.status === 'fulfilled' &&
    config.status === 'fulfilled'
  ) {
    return parsePackData({ pricing: pricing.value, keys: keys.value, config: config.value });
  }
  const problems = [pricing, keys, config].flatMap((r) => {
    if (r.status === 'fulfilled') return [];
    if (r.reason instanceof PackDataError) return r.reason.problems;
    throw r.reason;
  });
  throw new PackDataError(problems);
}

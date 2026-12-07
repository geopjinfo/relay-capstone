// A published real-model eval run (REQ-550): everything a reader needs to trust or repeat the
// numbers, in one file that the page under docs/evals/ is generated from. Plain checks rather
// than a schema library: this folder has no dependencies of its own.

export const SUITES = ['trustdesk'] as const;
export type Suite = (typeof SUITES)[number];

export const REPEATS = 3;
/** D-AO6: real-model evals spend at most this much per release on the model key. */
export const RELEASE_BUDGET_USD = 10;
const OPENROUTER_HOST = 'openrouter.ai';

export interface ProviderRouting {
  readonly only: readonly string[];
  readonly allow_fallbacks: false;
  readonly data_collection: 'deny';
  readonly [key: string]: unknown;
}

export interface RunModel {
  /** The pinned slug sent as AI_MODEL (D9, D-590). */
  readonly slug: string;
  readonly base_url: string;
  /** OpenRouter's provider pin; null for a call straight to the vendor. */
  readonly routing: ProviderRouting | null;
  readonly temperature: 0;
}

export interface PromptHash {
  readonly name: string;
  readonly sha256: string;
}

export interface Repeat {
  readonly date: string;
  readonly models_returned: readonly string[];
  readonly prompt_versions: readonly string[];
  readonly metrics: Readonly<Record<string, number | null>>;
}

export interface Miss {
  readonly case: string;
  readonly kind: string;
  /** 1-based repeat numbers the miss happened in. */
  readonly repeats: readonly number[];
  readonly detail: string;
}

export interface PublishedRun {
  readonly id: string;
  readonly suite: Suite;
  /** Spend is capped per release (D-AO6), so every run names the one it counts against. */
  readonly release: string;
  readonly date: string;
  readonly commit: string;
  readonly model: RunModel;
  readonly prompts: readonly PromptHash[];
  readonly dataset_sha256: string;
  readonly held_out_sha256: string;
  readonly repeats: readonly Repeat[];
  readonly cost_usd: number;
  readonly misses: readonly Miss[];
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;

export class RunFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`run file refused: ${problems.join('; ')}`);
  }
}

/** The model part of a slug: `openai/gpt-6-luna` and `gpt-6-luna` both give `gpt-6-luna`. */
const modelPart = (slug: string): string => slug.slice(slug.indexOf('/') + 1);

/**
 * True when a model a trace returned is the pinned slug, allowing a vendor prefix and a dated
 * snapshot suffix. A mock or a silent swap to another model fails it.
 */
export function answeredBy(returned: string, slug: string): boolean {
  const want = modelPart(slug);
  const got = modelPart(returned);
  return got === want || got.startsWith(`${want}-`);
}

function routingProblems(model: Json): string[] {
  const base = typeof model.base_url === 'string' ? model.base_url : '';
  const host = URL.canParse(base) ? new URL(base).hostname : '';
  const r = model.routing;
  if (host !== OPENROUTER_HOST) {
    return r === null ? [] : ['model.routing must be null unless model.base_url is OpenRouter'];
  }
  if (!isObject(r)) return ['an OpenRouter run needs model.routing (the D9 provider pin)'];
  const out: string[] = [];
  const only = r.only;
  if (!Array.isArray(only) || only.length === 0 || !only.every((x) => typeof x === 'string'))
    out.push('model.routing.only must name the providers allowed to serve the model');
  if (r.allow_fallbacks !== false) out.push('model.routing.allow_fallbacks must be false');
  if (r.data_collection !== 'deny') out.push("model.routing.data_collection must be 'deny'");
  return out;
}

const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const text = (o: Json, k: string): string => {
  const x = o[k];
  return typeof x === 'string' ? x : '';
};

function readRouting(model: Json): ProviderRouting | null {
  const r = model.routing;
  if (!isObject(r) || r.allow_fallbacks !== false || r.data_collection !== 'deny') return null;
  return { ...r, only: strs(r.only), allow_fallbacks: false, data_collection: 'deny' };
}

function readRepeat(r: unknown): Repeat {
  const o = isObject(r) ? r : {};
  const metrics: Record<string, number | null> = {};
  if (isObject(o.metrics))
    for (const [k, x] of Object.entries(o.metrics))
      if (typeof x === 'number' || x === null) metrics[k] = x;
  return {
    date: text(o, 'date'),
    models_returned: strs(o.models_returned),
    prompt_versions: strs(o.prompt_versions),
    metrics,
  };
}

function readMiss(m: unknown): Miss {
  const o = isObject(m) ? m : {};
  return {
    case: text(o, 'case'),
    kind: text(o, 'kind'),
    repeats: Array.isArray(o.repeats)
      ? o.repeats.filter((x): x is number => typeof x === 'number')
      : [],
    detail: text(o, 'detail'),
  };
}

/** Reads a run file and every problem that stops it being published (empty when none). */
export function readRun(v: unknown): { run: PublishedRun; problems: string[] } {
  const o = isObject(v) ? v : {};
  const out: string[] = isObject(v) ? [] : ['a run file is a JSON object'];
  const need = (ok: boolean, problem: string) => {
    if (!ok) out.push(problem);
  };
  const suite = SUITES.find((x) => x === o.suite);
  need(ID.test(text(o, 'id')), 'id must be lower-case letters, digits and dashes');
  need(suite !== undefined, `suite must be one of ${SUITES.join(', ')}`);
  need(text(o, 'release').trim() !== '', 'release must name the release the spend counts against');
  need(DAY.test(text(o, 'date')), 'date must be YYYY-MM-DD');
  need(COMMIT.test(text(o, 'commit')), 'commit must be a full 40-character sha');
  need(SHA256.test(text(o, 'dataset_sha256')), 'dataset_sha256 must be a sha256');
  need(SHA256.test(text(o, 'held_out_sha256')), 'held_out_sha256 must be a sha256');

  const model = isObject(o.model) ? o.model : {};
  const slug = text(model, 'slug');
  need(isObject(o.model), 'model is missing');
  need(
    slug !== '' && !/-latest$|^openrouter\/auto$|:/.test(slug),
    'model.slug must be a pinned model, not an alias or a variant',
  );
  need(model.temperature === 0, 'model.temperature must be 0');
  need(URL.canParse(text(model, 'base_url')), 'model.base_url must be a URL');
  out.push(...routingProblems(model));

  const prompts = Array.isArray(o.prompts) ? o.prompts : [];
  need(
    prompts.length > 0 &&
      prompts.every((p) => isObject(p) && text(p, 'name') !== '' && SHA256.test(text(p, 'sha256'))),
    'prompts must list each prompt with its sha256',
  );

  const repeats = Array.isArray(o.repeats) ? o.repeats.map(readRepeat) : [];
  need(repeats.length === REPEATS, `repeats must hold exactly ${String(REPEATS)} runs`);
  repeats.forEach((r, i) => {
    const n = String(i + 1);
    need(r.models_returned.length > 0, `repeat ${n} recorded no model answer`);
    const other = r.models_returned.filter((m) => !answeredBy(m, slug));
    need(other.length === 0, `repeat ${n} was answered by ${other.join(', ')}, not ${slug}`);
    need(DAY.test(r.date), `repeat ${n} date must be YYYY-MM-DD`);
  });

  const cost = typeof o.cost_usd === 'number' ? o.cost_usd : Number.NaN;
  need(Number.isFinite(cost) && cost >= 0, "cost_usd must be the run's spend in US dollars");
  const misses = Array.isArray(o.misses) ? o.misses : undefined;
  need(
    misses !== undefined &&
      misses.every((m) => isObject(m) && text(m, 'case') !== '' && Array.isArray(m.repeats)),
    'misses must list every miss (an empty list when there were none)',
  );

  const run: PublishedRun = {
    id: text(o, 'id'),
    suite: suite ?? 'trustdesk',
    release: text(o, 'release'),
    date: text(o, 'date'),
    commit: text(o, 'commit'),
    model: {
      slug,
      base_url: text(model, 'base_url'),
      routing: readRouting(model),
      temperature: 0,
    },
    prompts: prompts.map((p) => {
      const q = isObject(p) ? p : {};
      return { name: text(q, 'name'), sha256: text(q, 'sha256') };
    }),
    dataset_sha256: text(o, 'dataset_sha256'),
    held_out_sha256: text(o, 'held_out_sha256'),
    repeats,
    cost_usd: cost,
    misses: (misses ?? []).map(readMiss),
  };
  return { run, problems: out };
}

export function parseRun(v: unknown): PublishedRun {
  const { run, problems } = readRun(v);
  if (problems.length > 0) throw new RunFileError(problems);
  return run;
}

/** Releases whose runs together spent more than the D-AO6 cap, with the total. */
export function overBudget(runs: readonly PublishedRun[]): { release: string; usd: number }[] {
  const totals = new Map<string, number>();
  for (const r of runs) totals.set(r.release, (totals.get(r.release) ?? 0) + r.cost_usd);
  return [...totals]
    .filter(([, usd]) => usd > RELEASE_BUDGET_USD)
    .map(([release, usd]) => ({ release, usd: Math.round(usd * 100) / 100 }));
}

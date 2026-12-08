// A published real-model eval run (REQ-550): everything a reader needs to trust or repeat the
// numbers, in one file that the page under docs/evals/ is generated from. Plain checks rather
// than a schema library: this folder has no dependencies of its own.

export const SUITES = ['trustdesk', 'nl'] as const;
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
  /** AI_REASONING_EFFORT as sent (D-1910); null when none was sent. */
  readonly reasoning_effort: ReasoningEffort | null;
  readonly temperature: 0;
}

/** The values the worker and eval:nl accept for AI_REASONING_EFFORT (REQ-288). */
export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

// A run file from before D-1910 has no reasoning_effort; none was sent then.
function readReasoning(model: Json): ReasoningEffort | null {
  const r = model.reasoning_effort;
  return REASONING_EFFORTS.find((e) => e === r) ?? null;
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
const RELEASE = /^v\d+\.\d+\.\d+(-[0-9a-z.]+)?$/;

export class RunFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`run file refused: ${problems.join('; ')}`);
  }
}

/** The model part of a slug: `openai/gpt-6-luna` and `gpt-6-luna` both give `gpt-6-luna`. */
const splitSlug = (slug: string): { vendor: string | null; name: string } => {
  const i = slug.indexOf('/');
  return i === -1
    ? { vendor: null, name: slug }
    : { vendor: slug.slice(0, i), name: slug.slice(i + 1) };
};
const SNAPSHOT = /^-(\d{4}-\d{2}-\d{2}|\d{8})$/;

/**
 * True when a model a trace returned is the pinned slug: a vendor prefix may be missing on one
 * side (but never differ), and a dated snapshot suffix may follow. A sibling model such as
 * `-mini`, or a mock, fails it.
 */
export function answeredBy(returned: string, slug: string): boolean {
  const want = splitSlug(slug);
  const got = splitSlug(returned);
  if (want.vendor !== null && got.vendor !== null && want.vendor !== got.vendor) return false;
  if (got.name === want.name) return true;
  return got.name.startsWith(want.name) && SNAPSHOT.test(got.name.slice(want.name.length));
}

// The pack's mock LLM and Prism-lite's mock targets answer as `<word>-small` or `<word>-large`.
const MOCK_SLUG = /^[a-z]+-(small|large)$/;
// A trailing dot names the same host, so it can't dodge the checks below.
const hostOf = (base: string): string =>
  URL.canParse(base) ? new URL(base).hostname.toLowerCase().replace(/\.$/, '') : '';
const isOpenRouter = (host: string): boolean =>
  host === OPENROUTER_HOST || host.endsWith(`.${OPENROUTER_HOST}`);

/**
 * A real model is reached over https on a public DNS name. Any IP literal is refused, since
 * vendors serve on names and an address is how a compose network or a private host is reached.
 */
function baseUrlProblems(base: string): string[] {
  if (!URL.canParse(base)) return ['model.base_url must be a URL'];
  const u = new URL(base);
  const host = hostOf(base);
  const local =
    !host.includes('.') ||
    /^\d+\.\d+\.\d+\.\d+$|^\[/.test(host) ||
    /\.(localhost|local|internal|lan|home|test|example|invalid)$/.test(host);
  return u.protocol !== 'https:' || local
    ? ['model.base_url must be an https URL on a public host, not a mock or local server']
    : [];
}

function routingProblems(model: Json): string[] {
  const base = typeof model.base_url === 'string' ? model.base_url : '';
  const host = hostOf(base);
  const r = model.routing;
  if (!isOpenRouter(host)) {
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
      metrics[k] = typeof x === 'number' && Number.isFinite(x) ? x : x === null ? null : Number.NaN;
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
  need(
    RELEASE.test(text(o, 'release')),
    'release must be the release tag the spend counts against, such as v2.0.0',
  );
  need(DAY.test(text(o, 'date')), 'date must be YYYY-MM-DD');
  need(COMMIT.test(text(o, 'commit')), 'commit must be a full 40-character sha');
  need(SHA256.test(text(o, 'dataset_sha256')), 'dataset_sha256 must be a sha256');
  need(SHA256.test(text(o, 'held_out_sha256')), 'held_out_sha256 must be a sha256');

  const model = isObject(o.model) ? o.model : {};
  const slug = text(model, 'slug');
  need(isObject(o.model), 'model is missing');
  need(
    slug !== '' && !/-latest$|^openrouter\/auto$|:|~/i.test(slug) && !MOCK_SLUG.test(slug),
    'model.slug must be a pinned real model, not a mock, an alias or a variant',
  );
  need(model.temperature === 0, 'model.temperature must be 0');
  out.push(...baseUrlProblems(text(model, 'base_url')));
  out.push(...routingProblems(model));
  need(
    model.reasoning_effort === undefined ||
      model.reasoning_effort === null ||
      REASONING_EFFORTS.some((e) => e === model.reasoning_effort),
    `model.reasoning_effort must be null or one of ${REASONING_EFFORTS.join(', ')}`,
  );

  const prompts = Array.isArray(o.prompts) ? o.prompts : [];
  need(
    prompts.length > 0 &&
      prompts.every((p) => isObject(p) && text(p, 'name') !== '' && SHA256.test(text(p, 'sha256'))),
    'prompts must list each prompt with its sha256',
  );

  const repeats = Array.isArray(o.repeats) ? o.repeats.map(readRepeat) : [];
  need(repeats.length === REPEATS, `repeats must hold exactly ${String(REPEATS)} runs`);
  const metricNames = JSON.stringify(Object.keys(repeats[0]?.metrics ?? {}));
  repeats.forEach((r, i) => {
    const n = String(i + 1);
    const names = Object.keys(r.metrics);
    need(
      names.length > 0 && JSON.stringify(names) === metricNames,
      `repeat ${n} must carry the same metrics as repeat 1`,
    );
    need(
      Object.values(r.metrics).every((x) => x === null || Number.isFinite(x)),
      `repeat ${n} has a metric that is not a number or null`,
    );
    need(r.prompt_versions.length > 0, `repeat ${n} recorded no prompt version`);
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
      reasoning_effort: readReasoning(model),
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
  // A pre-release spends from its release's budget: v2.0.0-rc.1 counts against v2.0.0.
  const key = (release: string) => release.replace(/-.*$/, '');
  for (const r of runs) totals.set(key(r.release), (totals.get(key(r.release)) ?? 0) + r.cost_usd);
  return [...totals]
    .filter(([, usd]) => usd > RELEASE_BUDGET_USD)
    .map(([release, usd]) => ({ release, usd: Math.round(usd * 100) / 100 }));
}

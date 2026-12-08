// Stripe test mode for the manual real-API drill (REQ-483). Only a test-mode key is ever used:
// the drill creates and deletes customers, and a live key would do that to real data.
const TIMEOUT_MS = 15_000;

export const STRIPE_ORIGIN = 'https://api.stripe.com';

/**
 * Where the Stripe half goes: Stripe itself, or `stand-in` for the committed loopback stand-in
 * (stripe-stand-in.ts) that checks the drill without a sandbox. Nothing else is accepted, so a
 * typo can't send the key to another host.
 */
export function stripeTarget(
  env: Readonly<Record<string, string | undefined>>,
): 'stripe' | 'stand-in' {
  const target = env['STRIPE_DRILL_TARGET'];
  if (target === undefined || target === '' || target === 'stripe') return 'stripe';
  if (target === 'stand-in') return 'stand-in';
  throw new Error('STRIPE_DRILL_TARGET must be stripe or stand-in');
}

/** The key from STRIPE_TEST_SECRET_KEY, refused unless it is a test-mode secret or restricted key. */
export function stripeTestKey(env: Readonly<Record<string, string | undefined>>): string {
  const key = env['STRIPE_TEST_SECRET_KEY'];
  if (key === undefined || key === '') {
    throw new Error(
      'STRIPE_TEST_SECRET_KEY is not set: the real-API drill needs a Stripe sandbox key (sk_test_ or rk_test_)',
    );
  }
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
    throw new Error(
      'STRIPE_TEST_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_); refusing anything else',
    );
  }
  return key;
}

/** Drill rounds from RELAY_DRILL_ROUNDS, 3 if unset, 1 to 20. */
export function drillRounds(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env['RELAY_DRILL_ROUNDS'];
  if (raw === undefined || raw === '') return 3;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new Error('RELAY_DRILL_ROUNDS must be a whole number from 1 to 20');
  }
  return n;
}

/** Ids in `after` that `before` didn't have: the objects a round created. */
export function createdIds(before: ReadonlySet<string>, after: readonly string[]): string[] {
  return after.filter((id) => !before.has(id));
}

export interface RoundCount {
  /** Objects or effects the target made for one kill. */
  readonly effects: number;
  /** Every other check of the round held: SIGKILL, run succeeded, the right answer kept. */
  readonly ok: boolean;
}

/** Duplicates are effects past the first, summed over every kill. */
export function duplicates(rounds: readonly RoundCount[]): number {
  return rounds.reduce((sum, r) => sum + Math.max(0, r.effects - 1), 0);
}

async function stripe(
  origin: string,
  key: string,
  method: 'GET' | 'DELETE',
  path: string,
): Promise<unknown> {
  const res = await fetch(`${origin}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Stripe ${method} ${path} answered ${String(res.status)}`);
  return res.json();
}

function page(body: unknown): { ids: string[]; more: boolean } {
  if (typeof body !== 'object' || body === null)
    throw new Error('Stripe list answer is not an object');
  const data: unknown = Reflect.get(body, 'data');
  if (!Array.isArray(data)) throw new Error('Stripe list answer has no data array');
  const ids = data.map((item: unknown) => {
    const id: unknown =
      typeof item === 'object' && item !== null ? Reflect.get(item, 'id') : undefined;
    if (typeof id !== 'string') throw new Error('Stripe list item has no id');
    return id;
  });
  return { ids, more: Reflect.get(body, 'has_more') === true };
}

/** Every customer id created at or after `sinceUnix`, newest first. */
export async function customerIdsSince(
  origin: string,
  key: string,
  sinceUnix: number,
): Promise<string[]> {
  const all: string[] = [];
  for (let after: string | undefined; ;) {
    const query = `created[gte]=${String(sinceUnix)}&limit=100${after === undefined ? '' : `&starting_after=${after}`}`;
    const { ids, more } = page(await stripe(origin, key, 'GET', `/customers?${query}`));
    all.push(...ids);
    if (!more || ids.length === 0) return all;
    after = ids[ids.length - 1];
  }
}

export async function deleteCustomer(origin: string, key: string, id: string): Promise<void> {
  await stripe(origin, key, 'DELETE', `/customers/${encodeURIComponent(id)}`);
}

export interface DrillReportInput {
  readonly date: Date;
  readonly commit: string;
  readonly dirty: boolean;
  readonly node: string;
  readonly rounds: number;
  readonly target: 'stripe' | 'stand-in';
  readonly stripe: readonly RoundCount[];
  readonly ignoring: readonly RoundCount[];
}

/**
 * What RELAY_DRILL_OUT gets. `complete` is true only when every round of both halves finished,
 * so a drill that died partway can't pass for a release's number (REQ-484).
 */
export function drillReport(input: DrillReportInput): Record<string, unknown> {
  const half = (counts: readonly RoundCount[]) => ({
    kills: counts.length,
    duplicates: duplicates(counts),
  });
  return {
    req: 'REQ-483',
    date: input.date.toISOString(),
    commit: input.commit,
    dirty: input.dirty,
    node: input.node,
    rounds: input.rounds,
    complete: [input.stripe, input.ignoring].every(
      (half) => half.length === input.rounds && half.every((r) => r.ok),
    ),
    stripe_target: input.target,
    stripe: half(input.stripe),
    ignores_key: half(input.ignoring),
  };
}

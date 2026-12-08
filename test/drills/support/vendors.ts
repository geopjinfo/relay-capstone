import type { CheckFirstLookup } from '@relay/contract';
// The vendors of the REQ-592 drill: where each send goes, how the drill counts what one round
// made on the vendor's own API, and how it cleans up. The same code runs against the live APIs
// (keys from local env, never from CI) and against the loopback stand-ins (vendor-stand-in.ts).
const TIMEOUT_MS = 15_000;

export type VendorName = 'resend' | 'slack' | 'github';
export const VENDORS: readonly VendorName[] = ['resend', 'slack', 'github'];

type Env = Readonly<Record<string, string | undefined>>;

export interface Vendor {
  readonly name: VendorName;
  readonly target: 'live' | 'stand-in';
  /** Origin the step sends to and the drill reads from. */
  readonly origin: string;
  /** The bearer token, stored as the drill's connection secret. */
  readonly token: string;
  /** Whether the vendor dedupes a repeated send on Idempotency-Key. */
  readonly honoursKey: boolean;
  /**
   * The one send of the drill's workflow; `{{trigger.body.tag}}` marks what one round sends.
   * `via` sends through another origin, such as the lossy relay, instead of the vendor's own.
   */
  node(connection: string, via?: string): Readonly<Record<string, unknown>>;
  /**
   * The check-before-send lookup (REQ-481) for this send, or undefined when the vendor has none
   * that can find one round's send: it finds what was sent since `{{trigger.body.since}}`
   * (seconds) or `{{trigger.body.since_iso}}`, and the send runs only when it found nothing.
   */
  lookup(connection: string, via?: string): CheckFirstLookup | undefined;
  /** Ids of what rounds tagged `tag` made, oldest first. */
  effects(tag: string, sinceMs: number): Promise<string[]>;
  /** Removes (or, for GitHub issues, closes) what the drill made. */
  cleanup(ids: readonly string[]): Promise<void>;
}

/** A vendor the drill can't run, and the line the report shows for it. */
export interface Skipped {
  readonly name: VendorName;
  readonly skipped: string;
}

const set = (env: Env, key: string): string | undefined => {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
};

/** `live` (default) or `stand-in`, per vendor or for all through RELAY_DRILL_TARGET. */
export function vendorTarget(env: Env, name: VendorName): 'live' | 'stand-in' {
  const own = `${name.toUpperCase()}_DRILL_TARGET`;
  const from = set(env, own) === undefined ? 'RELAY_DRILL_TARGET' : own;
  const raw = set(env, from);
  if (raw === undefined || raw === 'live') return 'live';
  if (raw === 'stand-in') return 'stand-in';
  throw new Error(`${from} must be live or stand-in`);
}

async function call(
  origin: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'user-agent': 'relay-drill',
      ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${method} ${origin}${path} answered ${String(res.status)}`);
  return res.json();
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

// Tries every id, so one refused delete doesn't strand the rest, then names what failed.
async function eachOrThrow(
  what: string,
  ids: readonly string[],
  one: (id: string) => Promise<void>,
): Promise<void> {
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await one(id);
    } catch (err) {
      failed.push(`${id} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  if (failed.length > 0) throw new Error(`${what} failed for ${failed.join(', ')}`);
}

function resend(env: Env, target: 'live' | 'stand-in', standIn: string): Vendor | Skipped {
  const key = target === 'live' ? set(env, 'RESEND_TEST_KEY') : 'stand-in-token';
  if (key === undefined)
    return { name: 'resend', skipped: 'set RESEND_TEST_KEY (a Resend sandbox key)' };
  if (target === 'live' && !/^re_[A-Za-z0-9_]+$/.test(key)) {
    throw new Error('RESEND_TEST_KEY must be a Resend key (re_...)');
  }
  const origin = target === 'live' ? 'https://api.resend.com' : standIn;
  // Resend's test address: accepted and delivered without reaching a real inbox.
  const to = set(env, 'RESEND_DRILL_TO') ?? 'delivered@resend.dev';
  const from = set(env, 'RESEND_DRILL_FROM') ?? 'Relay drill <onboarding@resend.dev>';
  return {
    name: 'resend',
    target,
    origin,
    token: key,
    honoursKey: true,
    node: (connection, via = origin) => ({
      type: 'http_request',
      params: {
        method: 'POST',
        url: `${via}/emails`,
        headers: { Authorization: { $connection: connection } },
        body: { from, to: [to], subject: 'Relay drill {{trigger.body.tag}}', text: 'drill' },
      },
    }),
    async effects(tag) {
      // The newest 100 are plenty: a round sends at most two, and the drill runs one at a time.
      const page = await call(origin, key, 'GET', '/emails?limit=100');
      return list(field(page, 'data'))
        .filter((e) => field(e, 'subject') === `Relay drill ${tag}`)
        .map((e) => String(field(e, 'id')))
        .reverse();
    },
    // Resend's list can't be narrowed to one send, and Resend honours the key anyway.
    lookup: () => undefined,
    // A sent email can't be unsent; the test address keeps it out of real inboxes.
    cleanup: () => Promise.resolve(),
  };
}

function slack(env: Env, target: 'live' | 'stand-in', standIn: string): Vendor | Skipped {
  const token = target === 'live' ? set(env, 'SLACK_TEST_BOT_TOKEN') : 'stand-in-token';
  const channel = target === 'live' ? set(env, 'SLACK_TEST_CHANNEL') : 'C0DRILL';
  if (token === undefined || channel === undefined) {
    return {
      name: 'slack',
      skipped:
        'set SLACK_TEST_BOT_TOKEN (xoxb- bot token of a test workspace) and SLACK_TEST_CHANNEL',
    };
  }
  if (target === 'live' && !/^xoxb-[A-Za-z0-9-]+$/.test(token)) {
    throw new Error('SLACK_TEST_BOT_TOKEN must be a bot token (xoxb-...)');
  }
  const origin = target === 'live' ? 'https://slack.com' : standIn;
  return {
    name: 'slack',
    target,
    origin,
    token,
    honoursKey: false,
    node: (connection, via = origin) => ({
      type: 'http_request',
      params: {
        method: 'POST',
        url: `${via}/api/chat.postMessage`,
        headers: { Authorization: { $connection: connection } },
        body: { channel, text: 'Relay drill {{trigger.body.tag}}' },
      },
    }),
    // The drill's channel holds nothing else, so "anything since the round began" is this send.
    lookup: (connection, via = origin) => ({
      url: `${via}/api/conversations.history?channel=${encodeURIComponent(channel)}&oldest={{trigger.body.since}}&limit=1`,
      headers: { Authorization: { $connection: connection } },
      field: 'body.messages',
      op: 'equals',
      value: '[]',
    }),
    async effects(tag, sinceMs) {
      const oldest = (sinceMs / 1000).toFixed(6);
      const page = await call(
        origin,
        token,
        'GET',
        `/api/conversations.history?channel=${encodeURIComponent(channel)}&oldest=${oldest}&limit=200`,
      );
      if (field(page, 'ok') !== true)
        throw new Error(`Slack answered ${String(field(page, 'error'))}`);
      // A partial page could undercount a round; a drill channel should never hold 200.
      if (field(page, 'has_more') === true) {
        throw new Error('Slack history has more than 200 messages since the round began');
      }
      return list(field(page, 'messages'))
        .filter((m) => field(m, 'text') === `Relay drill ${tag}`)
        .map((m) => String(field(m, 'ts')))
        .reverse();
    },
    cleanup: (ids) =>
      eachOrThrow('Slack chat.delete', ids, async (ts) => {
        // Slack answers 200 with ok: false when it refuses.
        const done = await call(origin, token, 'POST', '/api/chat.delete', { channel, ts });
        if (field(done, 'ok') !== true) throw new Error(String(field(done, 'error')));
      }),
  };
}

function github(env: Env, target: 'live' | 'stand-in', standIn: string): Vendor | Skipped {
  const token = target === 'live' ? set(env, 'GITHUB_DRILL_TOKEN') : 'stand-in-token';
  const repo = target === 'live' ? set(env, 'GITHUB_DRILL_REPO') : 'acme/drill';
  if (token === undefined || repo === undefined) {
    return {
      name: 'github',
      skipped:
        'set GITHUB_DRILL_TOKEN (issues: write on a test repo) and GITHUB_DRILL_REPO (owner/name)',
    };
  }
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    repo.split('/').some((p) => /^\.+$/.test(p))
  ) {
    throw new Error('GITHUB_DRILL_REPO must be owner/name');
  }
  const origin = target === 'live' ? 'https://api.github.com' : standIn;
  const issues = `/repos/${repo}/issues`;
  return {
    name: 'github',
    target,
    origin,
    token,
    honoursKey: false,
    node: (connection, via = origin) => ({
      type: 'http_request',
      params: {
        method: 'POST',
        url: `${via}${issues}`,
        headers: {
          Authorization: { $connection: connection },
          Accept: 'application/vnd.github+json',
          'User-Agent': 'relay-drill',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        // Counted by title from the issue list: search lags, and GitHub drops labels silently
        // when the token's owner lacks push access.
        body: { title: 'Relay drill {{trigger.body.tag}}' },
      },
    }),
    // The issue list, not search: search indexes with a delay, so it can miss a fresh issue.
    lookup: (connection, via = origin) => ({
      url: `${via}${issues}?state=all&since={{trigger.body.since_iso}}&per_page=1`,
      headers: {
        Authorization: { $connection: connection },
        Accept: 'application/vnd.github+json',
        'User-Agent': 'relay-drill',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      field: 'body',
      op: 'equals',
      value: '[]',
    }),
    async effects(tag, sinceMs) {
      const since = new Date(sinceMs).toISOString();
      const page = await call(
        origin,
        token,
        'GET',
        `${issues}?state=all&sort=created&direction=desc&per_page=100&since=${since}`,
      );
      return list(page)
        .filter((i) => field(i, 'title') === `Relay drill ${tag}`)
        .map((i) => String(field(i, 'number')))
        .reverse();
    },
    cleanup: (ids) =>
      eachOrThrow('GitHub issue close', ids, async (n) => {
        await call(origin, token, 'PATCH', `${issues}/${n}`, { state: 'closed' });
      }),
  };
}

/** Each vendor ready to drill, or skipped with the env it needs. */
export function vendors(env: Env, standInOrigin: string): (Vendor | Skipped)[] {
  return VENDORS.map((name) => {
    const target = vendorTarget(env, name);
    if (name === 'resend') return resend(env, target, standInOrigin);
    if (name === 'slack') return slack(env, target, standInOrigin);
    return github(env, target, standInOrigin);
  });
}

export const isSkipped = (v: Vendor | Skipped): v is Skipped => 'skipped' in v;

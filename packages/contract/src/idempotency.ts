// The idempotency support badge (REQ-480, D-1264). Plain TypeScript with no schema library, so the
// builder chunk can import it without pulling zod into the console.

export const IDEMPOTENCY_SUPPORT = ['honoured', 'not_honoured', 'unknown'] as const;
export type IdempotencySupport = (typeof IDEMPOTENCY_SUPPORT)[number];

export const IDEMPOTENCY_SOURCES = ['node_type', 'vendor', 'connection', 'default'] as const;
export type IdempotencySource = (typeof IDEMPOTENCY_SOURCES)[number];

export interface StepIdempotency {
  readonly support: IdempotencySupport;
  readonly source: IdempotencySource;
  /** Who decided it: the node type, the vendor's name or the connection's name; null by default. */
  readonly by: string | null;
}

export function isIdempotencySupport(value: unknown): value is IdempotencySupport {
  return IDEMPOTENCY_SUPPORT.some((s) => s === value);
}

/**
 * Pack node types whose target is Relay's own: the mock-world contract replays a repeated
 * Idempotency-Key instead of acting twice (pack/docs/API_CONTRACT.md).
 */
const NODE_TYPE_SUPPORT: Readonly<Record<string, IdempotencySupport>> = {
  notify: 'honoured',
  order_action: 'honoured',
};

/**
 * The node types with a side effect, from the pack catalog, and the extension's call_operation
 * (REQ-494) and first-party steps (REQ-487); only these get a badge.
 */
export const SIDE_EFFECT_NODE_TYPES: readonly string[] = [
  'http_request',
  'notify',
  'order_action',
  'call_operation',
  'slack_message',
  'sheets_append_row',
  'airtable_create_record',
  'notion_create_page',
  'airtable_update_record',
  'notion_update_page',
  'sheets_update_row',
];

// First-party steps always reach one vendor, whatever their connection declares: none of Slack's
// chat.postMessage, Sheets' values.append, Airtable's create records or Notion's create a page
// keeps a key, so a resend posts, appends or creates again.
const FIRST_PARTY_VENDOR: Readonly<Record<string, VendorPreset>> = {
  slack_message: { vendor: 'Slack', support: 'not_honoured' },
  sheets_append_row: { vendor: 'Google Sheets', support: 'not_honoured' },
  airtable_create_record: { vendor: 'Airtable', support: 'not_honoured' },
  notion_create_page: { vendor: 'Notion', support: 'not_honoured' },
  // A repeated update sets the same values again; still no key, so it says what Airtable keeps.
  airtable_update_record: { vendor: 'Airtable', support: 'not_honoured' },
  notion_update_page: { vendor: 'Notion', support: 'not_honoured' },
  sheets_update_row: { vendor: 'Google Sheets', support: 'not_honoured' },
};

// A call_operation with one of these methods sends no step key, so a badge would mean nothing.
const READ_METHODS: readonly unknown[] = ['GET', 'HEAD', 'OPTIONS'];

interface VendorPreset {
  readonly vendor: string;
  readonly support: IdempotencySupport;
}

/**
 * Vendors checked against their own docs, keyed by exact https host. Stripe and Resend dedupe on
 * an Idempotency-Key header; Slack's APIs and incoming webhooks have no such header, so a resent
 * message posts twice. Exact hosts only: a lookalike or a subdomain is a different target.
 */
export const VENDOR_PRESETS: Readonly<Record<string, VendorPreset>> = {
  'api.stripe.com': { vendor: 'Stripe', support: 'honoured' },
  'api.resend.com': { vendor: 'Resend', support: 'honoured' },
  'slack.com': { vendor: 'Slack', support: 'not_honoured' },
  'hooks.slack.com': { vendor: 'Slack', support: 'not_honoured' },
};

// Weakest first, so the lower of two claims is the one a badge may show.
const RANK: Readonly<Record<IdempotencySupport, number>> = {
  not_honoured: 0,
  unknown: 1,
  honoured: 2,
};

const UNKNOWN: StepIdempotency = { support: 'unknown', source: 'default', by: null };

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The vendor preset for a literal https URL; a template anywhere in it means no preset. */
function presetFor(url: unknown): VendorPreset | undefined {
  if (typeof url !== 'string' || url.includes('{{')) return undefined;
  const parsed = URL.parse(url);
  if (parsed === null || parsed.protocol !== 'https:') return undefined;
  // A non-default port is a different service from the vendor's API.
  if (parsed.port !== '') return undefined;
  return Object.hasOwn(VENDOR_PRESETS, parsed.hostname)
    ? VENDOR_PRESETS[parsed.hostname]
    : undefined;
}

/** The connections a step's headers name, in header order. */
export function connectionsIn(headers: unknown): string[] {
  if (!isRecord(headers)) return [];
  const names: string[] = [];
  for (const value of Object.values(headers)) {
    if (!isRecord(value)) continue;
    const name = value['$connection'];
    if (typeof name === 'string') names.push(name);
  }
  return names;
}

/**
 * A step's badge: null for a step with no side effect. `declared` maps a connection's name to the
 * support its current version declares; a connection missing from it counts as undeclared.
 */
export function stepIdempotency(
  step: {
    readonly type: string;
    readonly params?: unknown;
    /**
     * A call_operation's target: the pinned operation's server, as the worker picks it (REQ-494,
     * D-1519). Left out where the caller hasn't read it, so no vendor preset applies.
     */
    readonly server?: string | null;
  },
  declared: ReadonlyMap<string, IdempotencySupport>,
): StepIdempotency | null {
  if (!SIDE_EFFECT_NODE_TYPES.includes(step.type)) return null;
  const byType = NODE_TYPE_SUPPORT[step.type];
  if (byType !== undefined) return { support: byType, source: 'node_type', by: step.type };
  const firstParty = Object.hasOwn(FIRST_PARTY_VENDOR, step.type)
    ? FIRST_PARTY_VENDOR[step.type]
    : undefined;
  if (firstParty !== undefined)
    return { support: firstParty.support, source: 'vendor', by: firstParty.vendor };
  const params = isRecord(step.params) ? step.params : {};
  const imported = step.type === 'call_operation';
  if (imported && READ_METHODS.includes(params['method'])) return null;
  // The spec's own Idempotency-Key never counts: the worker reserves that header (D-1514).
  const preset = presetFor(imported ? step.server : params['url']);
  if (preset !== undefined) return { support: preset.support, source: 'vendor', by: preset.vendor };
  // With two connections that disagree, the weaker claim stands: a badge must never overstate.
  let found: StepIdempotency | null = null;
  for (const name of connectionsIn(imported ? params['auth'] : params['headers'])) {
    const support = declared.get(name) ?? 'unknown';
    const next: StepIdempotency = { support, source: 'connection', by: name };
    if (found === null || RANK[support] < RANK[found.support]) found = next;
  }
  return found ?? UNKNOWN;
}

/** One line a person reads: only `honoured` may say "sent once". */
export function idempotencyLabel(support: IdempotencySupport): string {
  switch (support) {
    case 'honoured':
      return 'Sent once';
    case 'not_honoured':
      return 'May repeat';
    case 'unknown':
      return 'May repeat, not known';
  }
}

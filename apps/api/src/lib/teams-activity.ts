import { z } from 'zod';

/**
 * The hosts the Bot Connector serves Teams from, in Microsoft's public and GCC clouds. A stored
 * service URL is where the bot later sends its own token (REQ-462 part two), so an activity that
 * names any other host is refused even with a valid token.
 */
export const TEAMS_SERVICE_HOSTS: ReadonlySet<string> = new Set([
  'smba.trafficmanager.net',
  'smba.onyx.prod.teams.trafficmanager.net',
  'smba.infra.gcc.teams.microsoft.com',
]);

const Id = z.string().min(1).max(512);
const Account = z.looseObject({ id: Id, name: z.string().max(1_000).optional() });

/** The parts of a Bot Framework activity Relay reads; everything else is ignored. */
export const TeamsActivityBody = z.looseObject({
  type: z.string().min(1).max(64),
  channelId: z.string().max(64),
  serviceUrl: z.string().max(1_000),
  from: Account,
  recipient: Account,
  conversation: z.looseObject({
    // 255, as the audit trail's target id: an install is audited under its conversation.
    id: z.string().min(1).max(255),
    conversationType: z.string().max(64).optional(),
    name: z.string().max(1_000).optional(),
    tenantId: z.string().max(64).optional(),
  }),
  channelData: z
    .looseObject({
      tenant: z.looseObject({ id: z.string().max(64) }).optional(),
      team: z
        .looseObject({ id: z.string().max(512), name: z.string().max(1_000).optional() })
        .optional(),
      channel: z
        .looseObject({ id: z.string().max(512), name: z.string().max(1_000).optional() })
        .optional(),
      eventType: z.string().max(64).optional(),
    })
    .optional(),
  membersAdded: z.array(Account).max(1_000).optional(),
  membersRemoved: z.array(Account).max(1_000).optional(),
  action: z.string().max(64).optional(),
});
export type TeamsActivityBody = z.infer<typeof TeamsActivityBody>;

export type ConversationType = 'channel' | 'groupChat' | 'personal';

/** What one activity means to Relay in part one. */
export type TeamsEvent =
  | {
      readonly kind: 'installed';
      readonly tenantId: string;
      readonly conversationId: string;
      readonly conversationType: ConversationType;
      readonly serviceUrl: string;
      readonly name: string;
    }
  | { readonly kind: 'removed'; readonly tenantId: string; readonly conversationId: string }
  | { readonly kind: 'ignored'; readonly type: string };

/** Why an activity with a good token is still refused. */
export type TeamsRefusal = 'not_teams' | 'other_tenant' | 'service_url' | 'malformed';

/** `https://<allowed host>[:443]/<path>`, normalised to end in one slash; null otherwise. */
export function teamsServiceUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (url.port !== '' && url.port !== '443') return null;
  if (url.search !== '' || url.hash !== '' || !TEAMS_SERVICE_HOSTS.has(url.hostname)) return null;
  const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  // The table's CHECK holds a path to 256 characters; a longer one is refused here, not as a 500.
  if (path.length > 256) return null;
  return `https://${url.hostname}${path}`;
}

/**
 * Whether the activity repeats its token's serviceUrl claim, up to a trailing slash. Hosts are
 * judged by `readTeamsActivity`, so an off-list host is a refusal, not a bad token.
 */
export function sameServiceUrl(claim: string, activity: string): boolean {
  const trim = (u: string): string => (u.endsWith('/') ? u.slice(0, -1) : u);
  return claim !== '' && trim(claim) === trim(activity);
}

// Display text: control and bidi characters go, so a name can't spoof the console's picker.
const display = (v: string | undefined): string =>
  (v ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

function nameOf(a: TeamsActivityBody, type: ConversationType): string {
  if (type === 'channel') {
    const team = display(a.channelData?.team?.name);
    const channel = display(a.channelData?.channel?.name);
    const joined = [team, channel].filter((s) => s !== '').join(' / ');
    return display(joined) || 'Team channel';
  }
  if (type === 'personal') return display(a.from.name) || 'Personal chat';
  return display(a.conversation.name) || 'Group chat';
}

function typeOf(raw: string | undefined): ConversationType | null {
  return raw === 'channel' || raw === 'groupChat' || raw === 'personal' ? raw : null;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reads an activity whose token was already checked (REQ-462 part one). Only Teams activities
 * from the configured tenant, naming an allowed service host, are taken. The bot learns where
 * it is installed from `installationUpdate` (add or remove) and from `conversationUpdate` when
 * the bot itself is the member added or removed; a deleted team removes it too.
 */
export function readTeamsActivity(
  a: TeamsActivityBody,
  tenant: string,
): { ok: true; event: TeamsEvent } | { ok: false; reason: TeamsRefusal } {
  if (a.channelId !== 'msteams') return { ok: false, reason: 'not_teams' };
  const tenantId = (a.channelData?.tenant?.id ?? a.conversation.tenantId ?? '').toLowerCase();
  if (!GUID.test(tenantId)) return { ok: false, reason: 'malformed' };
  if (tenantId !== tenant) return { ok: false, reason: 'other_tenant' };
  const serviceUrl = teamsServiceUrl(a.serviceUrl);
  if (serviceUrl === null) return { ok: false, reason: 'service_url' };
  const conversationId = a.conversation.id;
  const bot = a.recipient.id;
  const removed = {
    ok: true as const,
    event: { kind: 'removed' as const, tenantId, conversationId },
  };

  let adds = false;
  if (a.type === 'installationUpdate') {
    if (a.action === 'add' || a.action === 'add-upgrade') adds = true;
    else if (a.action === 'remove' || a.action === 'remove-upgrade') return removed;
  } else if (a.type === 'conversationUpdate') {
    if (a.channelData?.eventType === 'teamDeleted') return removed;
    if (a.membersRemoved?.some((m) => m.id === bot) === true) return removed;
    adds = a.membersAdded?.some((m) => m.id === bot) === true;
  }
  if (!adds) return { ok: true, event: { kind: 'ignored', type: a.type } };
  const conversationType = typeOf(a.conversation.conversationType);
  if (conversationType === null) return { ok: false, reason: 'malformed' };
  return {
    ok: true,
    event: {
      kind: 'installed',
      tenantId,
      conversationId,
      conversationType,
      serviceUrl,
      name: nameOf(a, conversationType),
    },
  };
}

import {
  TEAMS_CARD_TEXT_MAX,
  TEAMS_VERB_APPROVE,
  TEAMS_VERB_REFRESH,
  TEAMS_VERB_REJECT,
  TeamsCardData,
  teamsServiceUrl,
} from '@relay/contract';
import { z } from 'zod';

const Id = z.string().min(1).max(512);
const Account = z.looseObject({
  id: Id,
  name: z.string().max(1_000).optional(),
  aadObjectId: z.string().max(64).optional(),
});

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
  name: z.string().max(128).optional(),
  // An invoke's payload; only an Adaptive Card action's is read, and checked where it is.
  value: z.unknown().optional(),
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
  | {
      readonly kind: 'press';
      readonly tenantId: string;
      readonly aadObjectId: string;
      readonly userName: string;
      readonly verb: TeamsVerb;
      readonly runId: string;
      readonly nodeId: string;
      /** The card's own line, as the client sent it back; display only. */
      readonly text: string | null;
      /** The reason box, trimmed; absent when empty. */
      readonly reason?: string;
    }
  | { readonly kind: 'ignored'; readonly type: string };

export type TeamsVerb = 'approve' | 'reject' | 'refresh';

const VERBS: Readonly<Record<string, TeamsVerb>> = {
  [TEAMS_VERB_APPROVE]: 'approve',
  [TEAMS_VERB_REJECT]: 'reject',
  [TEAMS_VERB_REFRESH]: 'refresh',
};

const AdaptiveCardAction = z.looseObject({
  action: z.looseObject({
    type: z.literal('Action.Execute'),
    verb: z.string().max(64),
    data: z.unknown(),
  }),
});

/** Why an activity with a good token is still refused. */
export type TeamsRefusal = 'not_teams' | 'other_tenant' | 'service_url' | 'malformed';

/**
 * Whether the activity repeats its token's serviceUrl claim, up to a trailing slash. Hosts are
 * judged by `readTeamsActivity`, so an off-list host is a refusal, not a bad token.
 */
export function sameServiceUrl(claim: string, activity: string): boolean {
  const trim = (u: string): string => (u.endsWith('/') ? u.slice(0, -1) : u);
  return claim !== '' && trim(claim) === trim(activity);
}

// Display text: control and bidi characters go, so a name can't spoof the console's picker.
const display = (v: string | undefined, max = 200): string =>
  Array.from(
    (v ?? '')
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, max)
    .join('');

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

  if (a.type === 'invoke') {
    if (a.name !== 'adaptiveCard/action')
      return { ok: true, event: { kind: 'ignored', type: a.type } };
    return readPress(a, tenantId);
  }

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

/**
 * An Adaptive Card `Action.Execute` from Relay's approval card (REQ-462 part three, D-1358).
 * The presser is named by their Entra object id; a press without one, or with data that isn't
 * the card's, is malformed. A verb that isn't Relay's is ignored.
 */
function readPress(
  a: TeamsActivityBody,
  tenantId: string,
): { ok: true; event: TeamsEvent } | { ok: false; reason: TeamsRefusal } {
  const parsed = AdaptiveCardAction.safeParse(a.value);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const verb = Object.hasOwn(VERBS, parsed.data.action.verb)
    ? VERBS[parsed.data.action.verb]
    : undefined;
  if (verb === undefined) return { ok: true, event: { kind: 'ignored', type: 'invoke' } };
  const aadObjectId = (a.from.aadObjectId ?? '').toLowerCase();
  const data = TeamsCardData.safeParse(parsed.data.action.data);
  if (!GUID.test(aadObjectId) || !data.success) return { ok: false, reason: 'malformed' };
  const reason = data.data.reason?.trim();
  return {
    ok: true,
    event: {
      kind: 'press',
      tenantId,
      aadObjectId,
      userName: a.from.name ?? '',
      verb,
      runId: data.data.r,
      nodeId: data.data.n,
      text: data.data.t === undefined ? null : display(data.data.t, TEAMS_CARD_TEXT_MAX) || null,
      ...(reason === undefined || reason === '' ? {} : { reason }),
    },
  };
}

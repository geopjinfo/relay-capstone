import { z } from 'zod';
import { Timestamp } from './common.js';

/**
 * The verbs of a Teams approval card's `Action.Execute` buttons (REQ-462 part three, D-1358).
 * `refresh` is the card's own refresh action, which Teams invokes when someone views it.
 */
export const TEAMS_VERB_APPROVE = 'relay.approve';
export const TEAMS_VERB_REJECT = 'relay.reject';
export const TEAMS_VERB_REFRESH = 'relay.refresh';
export const TEAMS_REASON_INPUT = 'reason';
/** The card's own line travels with each action, so a refreshed card can show it again. */
export const TEAMS_CARD_TEXT_MAX = 500;

/**
 * What every action on the card carries: the run and gate, as Slack's buttons do, the card's
 * line, and the reason box's text, which Teams merges in under its input id. All of it comes
 * from the client, so the run and gate are only a lookup key.
 */
export const TeamsCardData = z.looseObject({
  r: z.string().regex(/^run_[A-Za-z0-9_-]{1,100}$/),
  n: z.string().min(1).max(200),
  t: z.string().max(TEAMS_CARD_TEXT_MAX).optional(),
  [TEAMS_REASON_INPUT]: z.string().max(4_000).optional(),
});
export type TeamsCardData = z.infer<typeof TeamsCardData>;

type Json = Record<string, unknown>;

const card = (body: Json[], extra: Json = {}): Json => ({
  $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
  type: 'AdaptiveCard',
  version: '1.4',
  body,
  ...extra,
});

const line = (text: string, more: Json = {}): Json => ({
  type: 'TextBlock',
  text,
  wrap: true,
  ...more,
});

/**
 * A pending approval as the Teams bot's card: the line, an optional note for the person who
 * pressed, a reason box, an optional link button, and Approve and Reject. Its refresh action
 * lets Teams fetch the current state when someone views it, so a decided card stops offering
 * the buttons (Teams refreshes on view in conversations of up to 60 people, and offers a
 * "Refresh card" in larger ones).
 */
export function teamsPendingCard(
  text: string,
  gate: { readonly r: string; readonly n: string },
  extra: { readonly note?: string; readonly linkUrl?: string } = {},
): Json {
  const data = { r: gate.r, n: gate.n, t: text.slice(0, TEAMS_CARD_TEXT_MAX) };
  const execute = (title: string, verb: string, style: string): Json => ({
    type: 'Action.Execute',
    title,
    verb,
    style,
    data,
  });
  return card(
    [
      line(text),
      ...(extra.note === undefined ? [] : [line(extra.note, { color: 'attention' })]),
      {
        type: 'Input.Text',
        id: TEAMS_REASON_INPUT,
        label: 'Reason (needed to reject)',
        isMultiline: true,
        maxLength: 1_000,
      },
    ],
    {
      refresh: { action: { type: 'Action.Execute', verb: TEAMS_VERB_REFRESH, data } },
      actions: [
        ...(extra.linkUrl === undefined
          ? []
          : [{ type: 'Action.OpenUrl', title: 'Link your account', url: extra.linkUrl }]),
        execute('Approve', TEAMS_VERB_APPROVE, 'positive'),
        execute('Reject', TEAMS_VERB_REJECT, 'destructive'),
      ],
    },
  );
}

/** A card with lines only: any other event, or an approval that has ended. */
export function teamsLineCard(...texts: readonly string[]): Json {
  return card(texts.map((t) => line(t)));
}

/**
 * The hosts the Bot Connector serves Teams from, in Microsoft's public and GCC clouds. The bot
 * sends its own app token to these hosts only (REQ-462), so a service URL on any other host is
 * refused wherever it is read: an activity, an endpoint, a send.
 */
export const TEAMS_SERVICE_HOSTS: ReadonlySet<string> = new Set([
  'smba.trafficmanager.net',
  'smba.onyx.prod.teams.trafficmanager.net',
  'smba.infra.gcc.teams.microsoft.com',
]);

/** `https://<allowed host>[:443]/<path>`, normalised to end in one slash; null otherwise. */
export function teamsServiceUrl(raw: string): string | null {
  const url = URL.parse(raw);
  if (url === null) return null;
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (url.port !== '' && url.port !== '443') return null;
  if (url.search !== '' || url.hash !== '' || !TEAMS_SERVICE_HOSTS.has(url.hostname)) return null;
  const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  // The table's CHECK holds a path to 256 characters; a longer one is refused here, not as a 500.
  if (path.length > 256) return null;
  return `https://${url.hostname}${path}`;
}

const ACTIVITIES = /^(.*\/)v3\/conversations\/([^/?#]+)\/activities$/;

/**
 * A `teams_bot` endpoint's URL (REQ-462 part two): the Bot Connector's address for posting into
 * one conversation, `{serviceUrl}v3/conversations/{id}/activities`.
 */
export function teamsBotUrl(serviceUrl: string, conversationId: string): string {
  return `${serviceUrl}v3/conversations/${encodeURIComponent(conversationId)}/activities`;
}

/**
 * The service URL and conversation a `teams_bot` URL names, or null when it isn't one on an
 * allowed host. Read again before every send, so the bot's token never leaves Microsoft's hosts.
 */
export function parseTeamsBotUrl(
  url: string,
): { readonly serviceUrl: string; readonly conversationId: string } | null {
  const m = ACTIVITIES.exec(url);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const serviceUrl = teamsServiceUrl(m[1]);
  if (serviceUrl === null || serviceUrl !== m[1]) return null;
  let conversationId: string;
  try {
    conversationId = decodeURIComponent(m[2]);
  } catch (err) {
    if (err instanceof URIError) return null;
    throw err;
  }
  // A dot segment would be resolved away on the wire and post to another Connector path.
  if (conversationId === '' || conversationId === '.' || conversationId === '..') return null;
  if (conversationId.length > 255) return null;
  // One spelling per conversation, so the same one can't be added twice under two encodings.
  return teamsBotUrl(serviceUrl, conversationId) === url ? { serviceUrl, conversationId } : null;
}

/** An Entra tenant or object id, as Teams sends them, lower-cased: Relay compares them as text. */
export const EntraId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** The one-time code from the link Teams offers an unlinked user: 32 random bytes, base64url. */
export const TeamsLinkCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const TeamsLinkRequest = z.strictObject({
  code: TeamsLinkCode.describe('The code from the link Relay sent you in Teams'),
});

/**
 * Spends a code. The account the preview showed is required, so a code for any other account
 * is refused and stays unspent (REQ-462 part three).
 */
export const TeamsLinkConfirm = z.strictObject({
  code: TeamsLinkRequest.shape.code,
  tenant_id: EntraId.describe('The Entra tenant the preview showed'),
  aad_object_id: EntraId.describe('The Entra object id the preview showed'),
});

export const TeamsLink = z.strictObject({
  tenant_id: EntraId,
  aad_object_id: EntraId,
  linked_at: Timestamp,
});

/** Whose Teams account a code would link: shown for the person to confirm before linking. */
export const TeamsLinkPreview = z.strictObject({
  tenant_id: EntraId,
  aad_object_id: EntraId,
  user_name: z.string().describe('The Teams display name, as plain text; display only'),
  expires_at: Timestamp,
});

export const TeamsLinkList = z.strictObject({ links: z.array(TeamsLink) });

/** A conversation the Teams bot is installed in, as an admin picks one for a `teams_bot` endpoint. */
export const TeamsConversation = z.strictObject({
  conversation_id: z.string(),
  conversation_type: z.enum(['channel', 'groupChat', 'personal']),
  name: z.string().describe('Team / channel, the person, or the group chat; display only'),
  bot_url: z.string().describe('The URL a `teams_bot` endpoint for this conversation uses'),
  installed_at: Timestamp,
});
export const TeamsConversationList = z.strictObject({
  conversations: z.array(TeamsConversation),
});

export const TeamsLinkParams = z.strictObject({ tenantId: EntraId, aadObjectId: EntraId });

export type TeamsLinkRequest = z.infer<typeof TeamsLinkRequest>;
export type TeamsLinkConfirm = z.infer<typeof TeamsLinkConfirm>;
export type TeamsLink = z.infer<typeof TeamsLink>;
export type TeamsLinkList = z.infer<typeof TeamsLinkList>;
export type TeamsConversation = z.infer<typeof TeamsConversation>;
export type TeamsConversationList = z.infer<typeof TeamsConversationList>;
export type TeamsLinkPreview = z.infer<typeof TeamsLinkPreview>;
export type TeamsLinkParams = z.infer<typeof TeamsLinkParams>;

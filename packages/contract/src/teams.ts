/**
 * What a Teams approval card's buttons send back (REQ-462): `relay` names the choice, `r` and `n`
 * the run and gate, as Slack's buttons do; Teams adds the reason box's text under its input id.
 */
export const TEAMS_APPROVE = 'approve';
export const TEAMS_REJECT = 'reject';
export const TEAMS_REASON_INPUT = 'reason';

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

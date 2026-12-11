import type { Actor } from './permissions.js';

/** How the demo token is named in author and version columns (D-2621). */
export const DEMO_TOKEN_AUTHOR = 'demo-token';

/** The name a request's actor is stored under: the user, the key, or the demo token. */
export function actorName(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return DEMO_TOKEN_AUTHOR;
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

import type { Showcase, ShowcaseId } from './model.js';

/** What each tab says above its graph. */
export const CAPTIONS: Readonly<Record<ShowcaseId, string>> = {
  refund:
    'Refund with no double charge: AI checks a refund request against the policy, a person approves it, and the refund goes out under its idempotency key, so an order service that honours the key acts on it at most once.',
  triage:
    'Support triage with injection defence: AI sorts a ticket, unsure answers go to a person, and the input guard holds a ticket that tries to instruct the AI.',
  incident:
    'Incident to rollback: AI summarises an alert, a person approves the rollback, and Relay opens the revert pull request on GitHub.',
};

export const HINTS: Readonly<Record<Showcase['moment'], string>> = {
  restart: 'Press Play, then Restart worker while a step is in flight to stop the worker mid-run.',
  injection:
    'Press Play to watch a normal ticket, or Try an injection to send one that tries to instruct the AI.',
};

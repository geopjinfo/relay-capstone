import type { Trigger } from './workflow.js';

type Extra = Omit<Trigger, 'type' | 'secret' | 'cron'>;

/** `POST /hooks/{id}` with `X-Relay-Secret`; read the secret from your environment, never source. */
export const webhook = (opts: { readonly secret: string } & Extra): Trigger => ({
  type: 'webhook',
  ...opts,
});

/** A five-field cron, read in UTC unless `timezone` names an IANA zone. */
export const schedule = (opts: { readonly cron: string } & Extra): Trigger => ({
  type: 'schedule',
  ...opts,
});

/** Started by `POST /workflows/{id}/trigger`; its `input` becomes `trigger.body`. */
export const manual = (opts: Extra = {}): Trigger => ({ type: 'manual', ...opts });

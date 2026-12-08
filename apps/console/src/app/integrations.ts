import type { FlagName, FlagsResponse } from '@relay/contract';
import type { AdminSectionId } from './settings.js';

const RUNBOOK = 'https://github.com/geopjinfo/relay-capstone/blob/main/docs/RUNBOOK.md';

export interface Integration {
  readonly id: string;
  readonly name: string;
  /** One plain sentence on what it does, for both views. */
  readonly summary: string;
  /** What an operator does to turn it on, in plain words. */
  readonly needs: string;
  /** Every boot flag that must be on. Empty means it works in every profile. */
  readonly flags: readonly FlagName[];
  /** The Admin page that manages it, when the console has one. */
  readonly admin: AdminSectionId | null;
  /** Only admins and owners can use its Admin page; others see why instead (REQ-437). */
  readonly adminsOnly: boolean;
  /** The runbook section that explains it. */
  readonly docs: string;
}

/**
 * Every integration Relay ships today (REQ-476, D-1276). Static on purpose: the boot flags the
 * shell already reads decide each one's status, so the page makes no API call of its own.
 */
export const INTEGRATIONS: readonly Integration[] = [
  {
    id: 'inbound-webhooks',
    name: 'Inbound webhooks',
    summary: 'Another system starts a run by sending a request to the workflow’s webhook URL.',
    needs: 'Nothing to turn on. Each webhook workflow has its own URL and shared secret.',
    flags: [],
    admin: 'inbound-webhooks',
    adminsOnly: false,
    docs: `${RUNBOOK}#signed-webhooks`,
  },
  {
    id: 'schedules',
    name: 'Schedules',
    summary: 'A published workflow with a schedule trigger starts on its own at the times you set.',
    needs: 'An operator turns on schedules for the api.',
    flags: ['RELAY_SCHEDULES'],
    admin: 'schedules',
    adminsOnly: false,
    docs: `${RUNBOOK}#schedules`,
  },
  {
    id: 'outbound-webhooks',
    name: 'Outbound webhooks',
    summary: 'Relay sends signed run updates to a URL you choose, and retries when it is down.',
    needs: 'An operator turns on outbound webhooks and the secrets store.',
    flags: ['RELAY_WEBHOOKS', 'RELAY_SECRETS'],
    admin: 'outbound-webhooks',
    adminsOnly: true,
    docs: `${RUNBOOK}#outbound-webhooks`,
  },
  {
    id: 'secrets',
    name: 'Secrets',
    summary: 'Keep passwords and tokens out of workflows. Steps use them by name.',
    needs: 'An operator turns on the secrets store and gives it a key.',
    flags: ['RELAY_SECRETS'],
    admin: 'secrets',
    adminsOnly: true,
    docs: `${RUNBOOK}#secrets-store`,
  },
  {
    id: 'connections',
    name: 'Connections',
    summary:
      'Save the sign-in details for an outside service once, limited to the sites you allow.',
    needs:
      'An operator turns on connections and the secrets store. Admins add them through the API.',
    flags: ['RELAY_CONNECTIONS', 'RELAY_SECRETS'],
    admin: null,
    adminsOnly: false,
    docs: `${RUNBOOK}#connections`,
  },
  {
    id: 'knowledge-bases',
    name: 'Knowledge bases',
    summary: 'Upload text once, and a retrieve step finds the passages that answer a question.',
    needs:
      'An operator turns on knowledge bases and the extension steps, and sets an embeddings provider for the api and the workers.',
    flags: ['RELAY_KNOWLEDGE_BASE', 'RELAY_EXT_CATALOG'],
    admin: null,
    adminsOnly: false,
    docs: `${RUNBOOK}#knowledge-bases`,
  },
  {
    id: 'api-keys',
    name: 'API keys',
    summary: 'Scripts and other services call Relay with a key that only does what you allow.',
    needs: 'An operator turns on API keys.',
    flags: ['RELAY_API_KEYS'],
    admin: 'api-keys',
    adminsOnly: true,
    docs: `${RUNBOOK}#api-keys`,
  },
  {
    id: 'event-stream',
    name: 'Live run updates',
    summary: 'Other tools follow runs as they change, over one open connection.',
    needs: 'An operator turns on the event stream.',
    flags: ['RELAY_EVENT_STREAM'],
    admin: null,
    adminsOnly: false,
    docs: `${RUNBOOK}#event-streams-sse`,
  },
  {
    id: 'single-sign-on',
    name: 'Single sign-on',
    summary: 'People sign in with your company’s identity provider.',
    needs: 'An operator registers Relay with the provider and turns on SSO.',
    flags: ['RELAY_OIDC_LOGIN'],
    admin: null,
    adminsOnly: false,
    docs: `${RUNBOOK}#oidc-sign-in`,
  },
  {
    id: 'ai-gateway',
    name: 'AI gateway',
    summary: 'AI steps go through one gateway that tracks cost, caches answers and falls back.',
    needs: 'An operator runs the gateway and points the workers at it.',
    flags: ['RELAY_AI_GATEWAY'],
    admin: null,
    adminsOnly: false,
    docs: `${RUNBOOK}#ai-gateway-production`,
  },
];

export type IntegrationStatus =
  | { readonly state: 'ready' }
  /** `missing` lists the flags still off, in the order the entry names them. */
  | { readonly state: 'off'; readonly missing: readonly FlagName[] }
  /** Every flag here is production only, so graded can never turn it on. */
  | { readonly state: 'not_in_profile' };

export function integrationStatus(
  integration: Pick<Integration, 'flags'>,
  boot: FlagsResponse,
): IntegrationStatus {
  if (integration.flags.length === 0) return { state: 'ready' };
  const reported = new Map(boot.flags.map((flag) => [flag.name, flag]));
  // Graded leaves out or forces off every production-only flag, so "turn it on" would mislead.
  const gradedCanSet = integration.flags.every((name) => reported.get(name)?.graded === 'settable');
  if (boot.profile === 'graded' && !gradedCanSet) return { state: 'not_in_profile' };
  const missing = integration.flags.filter((name) => reported.get(name)?.value !== true);
  return missing.length === 0 ? { state: 'ready' } : { state: 'off', missing };
}

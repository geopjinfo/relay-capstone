import type { AuditEvent } from '@relay/contract';
import { toTimeRange, type TimeRange } from './run-filter.js';

/*
 * The audit log's filters as they sit in the URL (REQ-257): `#/settings/audit?area=secrets&
 * outcome=denied&range=7d&target=wf_x&event=812`. Each facet takes one value, as the api does
 * (REQ-215b). Unknown values are dropped. The lists mirror the contract's without importing it
 * at runtime; a unit test holds them equal.
 */

export const AUDIT_AREA_FILTERS = [
  'auth',
  'members',
  'api_keys',
  'workflows',
  'secrets',
  'webhooks',
  'schedules',
  'runs',
  'approvals',
  'data',
  'platform',
] as const satisfies readonly AuditEvent['area'][];
/** The api's export cap without a narrower range (REQ-215b); a unit test holds it to the contract. */
export const AUDIT_EXPORT_LIMIT = 50_000;

export const AUDIT_OUTCOME_FILTERS = [
  'success',
  'failure',
  'denied',
] as const satisfies readonly AuditEvent['outcome'][];
export const AUDIT_CHANNEL_FILTERS = [
  'console',
  'api',
  'cli',
  'scheduler',
  'system',
] as const satisfies readonly AuditEvent['channel'][];
export const AUDIT_ACTOR_FILTERS = [
  'user',
  'api_key',
  'demo_token',
  'system',
] as const satisfies readonly AuditEvent['actor_type'][];

export interface AuditFilter {
  area: AuditEvent['area'] | null;
  outcome: AuditEvent['outcome'] | null;
  channel: AuditEvent['channel'] | null;
  actorType: AuditEvent['actor_type'] | null;
  range: TimeRange | null;
  /** An exact target id: the api matches ids exactly (REQ-215b). */
  target: string | null;
  /** The event open in the side panel. */
  event: string | null;
}

export interface AuditSearchText {
  area?: string | undefined;
  outcome?: string | undefined;
  channel?: string | undefined;
  actor?: string | undefined;
  range?: string | undefined;
  target?: string | undefined;
  event?: string | undefined;
}

function oneOf<T extends string>(list: readonly T[], value: string | undefined): T | null {
  return list.find((v) => v === value) ?? null;
}

/** The api's `targetId` limit (REQ-215b). */
const TARGET_MAX = 255;

export function parseAuditFilter(search: AuditSearchText): AuditFilter {
  const target = search.target ?? '';
  const event = search.event ?? '';
  return {
    area: oneOf(AUDIT_AREA_FILTERS, search.area),
    outcome: oneOf(AUDIT_OUTCOME_FILTERS, search.outcome),
    channel: oneOf(AUDIT_CHANNEL_FILTERS, search.channel),
    actorType: oneOf(AUDIT_ACTOR_FILTERS, search.actor),
    range: toTimeRange(search.range),
    target: target === '' || target.length > TARGET_MAX ? null : target,
    event: /^[1-9][0-9]{0,18}$/.test(event) ? event : null,
  };
}

export function auditFilterSearch(filter: AuditFilter): AuditSearchText {
  return {
    area: filter.area ?? undefined,
    outcome: filter.outcome ?? undefined,
    channel: filter.channel ?? undefined,
    actor: filter.actorType ?? undefined,
    range: filter.range ?? undefined,
    target: filter.target ?? undefined,
    event: filter.event ?? undefined,
  };
}

export function isAuditFiltered(filter: AuditFilter): boolean {
  return (
    filter.area !== null ||
    filter.outcome !== null ||
    filter.channel !== null ||
    filter.actorType !== null ||
    filter.range !== null ||
    filter.target !== null
  );
}

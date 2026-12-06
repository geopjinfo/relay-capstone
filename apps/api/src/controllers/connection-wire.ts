import type {
  Connection,
  ConnectionConsent,
  ConnectionSummary as WireSummary,
  ConnectionVersion as WireVersion,
} from '@relay/contract';
import type {
  ConnectionConsentView as ConsentView,
  ConnectionDetail,
  ConnectionSummaryView,
  ConnectionVersionView,
} from '../services/connection-service.js';

// The connection's wire shape, shared by the connection and consent controllers.

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

export function toSummary(s: ConnectionSummaryView): WireSummary {
  return {
    name: s.name,
    type: s.type,
    status: s.status,
    current_version: s.currentVersion,
    allowed_origins: [...s.allowedOrigins],
    idempotency: s.idempotency,
    last_checked_at: iso(s.lastCheckedAt),
    last_error: s.lastError,
    updated_at: s.updatedAt.toISOString(),
  };
}

function toVersion(v: ConnectionVersionView): WireVersion {
  return {
    version: v.version,
    type: v.type,
    config: { ...v.config },
    allowed_origins: [...v.allowedOrigins],
    idempotency: v.idempotency,
    secrets_from_version: v.secretsFrom,
    created_at: v.createdAt.toISOString(),
  };
}

function toConsent(c: ConsentView): ConnectionConsent {
  if (c.status === 'none') return { status: 'none' };
  if (c.status === 'granted') return { status: 'granted', granted_at: c.grantedAt.toISOString() };
  return { status: 'revoked', revoked_at: c.revokedAt.toISOString(), reason: c.reason };
}

export const toWire = (d: ConnectionDetail): Connection => ({
  ...toSummary(d.summary),
  versions: d.versions.map(toVersion),
  ...(d.consent === undefined ? {} : { consent: toConsent(d.consent) }),
});

import type { AuditSource } from './audit-source.js';
import type { ProviderConnection } from './gateway-schemas.js';

// The port the connection routes audit through (REQ-424), so routes needn't import a service.
export type ConnectionChange =
  | { readonly operation: 'register'; readonly connection: ProviderConnection }
  | { readonly operation: 'setEnabled'; readonly connection: ProviderConnection }
  // A test changes nothing, but its probe can cost a provider call, so it is audited too.
  | { readonly operation: 'test'; readonly connectionId: string; readonly ok: boolean };

export interface ProviderConnectionAudit {
  /** One audit row for a change the gateway already made; false when the row couldn't be written. */
  record(source: AuditSource, change: ConnectionChange): Promise<boolean>;
  /** The gateway's answer to a change was lost, so it may have landed with no row behind it. */
  outcomeUnknown(
    operation: ConnectionChange['operation'],
    connectionId: string | null,
    reason: string,
  ): void;
}

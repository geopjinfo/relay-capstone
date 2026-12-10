import type { AuditEvent, OrgAuditEvent } from '@relay/contract';

/** The CSV columns, in order; the JSONL lines carry the same fields as the list. */
export const AUDIT_CSV_COLUMNS = [
  'id',
  'occurred_at',
  'actor_type',
  'actor_id',
  'channel',
  'area',
  'action',
  'target_type',
  'target_id',
  'outcome',
  'summary',
  'request_id',
  'trace_id',
  'sealed',
] as const;

/** The org export's columns (REQ-767): the workspace's, then which workspace. */
export const ORG_AUDIT_CSV_COLUMNS = [...AUDIT_CSV_COLUMNS, 'workspace_id'] as const;

/**
 * One CSV cell (RFC 4180). A cell a spreadsheet would read as a formula gets a leading `'`, so
 * an exported target id or comment can't run when the file is opened (OWASP CSV injection).
 */
export function csvCell(value: string | null | boolean): string {
  if (value === null) return '';
  let text = String(value);
  // Some spreadsheets skip leading spaces before reading a formula, so look past them.
  if (/^[ ]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(events: readonly AuditEvent[]): string {
  return csvOf(events, AUDIT_CSV_COLUMNS);
}

export function toOrgCsv(events: readonly OrgAuditEvent[]): string {
  return csvOf(events, ORG_AUDIT_CSV_COLUMNS);
}

function csvOf<E extends AuditEvent>(events: readonly E[], columns: readonly (keyof E)[]): string {
  const lines = [columns.map(String).join(',')];
  for (const e of events) {
    lines.push(
      columns
        .map((c) => {
          const v: unknown = e[c];
          // The summary is the one object column; everything else is text, a flag or null.
          return csvCell(
            typeof v === 'string' || typeof v === 'boolean' || v === null ? v : JSON.stringify(v),
          );
        })
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** One JSON object per line, newline-terminated; an empty export is an empty body. */
export function toJsonl(events: readonly (AuditEvent | OrgAuditEvent)[]): string {
  return events.map((e) => `${JSON.stringify(e)}\n`).join('');
}

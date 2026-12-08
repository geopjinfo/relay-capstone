import type { StepErrorCode, StepResult } from '../types.js';

/**
 * Each first-party step's one vendor origin (REQ-487, REQ-473): the executor builds its url from
 * it, and the worker opens the step's connection only when the connection allows it.
 */
export const FIRST_PARTY_ORIGINS = Object.freeze({
  slack_message: 'https://slack.com',
  sheets_append_row: 'https://sheets.googleapis.com',
  airtable_create_record: 'https://api.airtable.com',
  airtable_find_records: 'https://api.airtable.com',
  airtable_update_record: 'https://api.airtable.com',
  notion_create_page: 'https://api.notion.com',
  notion_query_pages: 'https://api.notion.com',
  notion_update_page: 'https://api.notion.com',
  sheets_find_rows: 'https://sheets.googleapis.com',
  sheets_update_row: 'https://sheets.googleapis.com',
} as const);
export type FirstPartyNodeType = keyof typeof FIRST_PARTY_ORIGINS;

export function isFirstPartyNodeType(type: string): type is FirstPartyNodeType {
  return Object.hasOwn(FIRST_PARTY_ORIGINS, type);
}

export type Failed = Extract<StepResult, { kind: 'failed' }>;

export function refused(code: StepErrorCode, message: string): Failed {
  return { kind: 'failed', class: 'permanent', error: { code, message } };
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The opened credential: the worker swaps the reference for its header value before running. */
export function authorization(auth: unknown): string | null {
  if (!isRecord(auth)) return null;
  for (const [name, value] of Object.entries(auth))
    if (name.toLowerCase() === 'authorization' && typeof value === 'string' && value !== '')
      return value;
  return null;
}

/**
 * A param as text: templates render to text, a whole-value template can hand over a number or
 * boolean, and an object or a list is null so the step refuses it by name rather than as empty.
 */
export function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return value === undefined || value === null ? '' : null;
}

/** A name that may sit in a url path: not blank, at most `max` characters, no control character. */
export function badName(name: string, max: number): boolean {
  if (name.trim() === '' || name.length > max) return true;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** A find's `limit`: a whole number from 1 to `max`, 10 when left out; null when it isn't one. */
export function findLimit(raw: unknown, max: number): number | null {
  const limit = raw === undefined || raw === null ? 10 : raw;
  return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= max
    ? limit
    : null;
}

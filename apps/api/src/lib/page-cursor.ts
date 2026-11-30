import { z } from 'zod';

/**
 * The approvals and workflows cursors (REQ-225): base64url of a JSON array whose first item names
 * the list, so a cursor from one list is refused by another. Opaque to clients.
 */
export function encodePageCursor(list: string, parts: readonly string[]): string {
  return Buffer.from(JSON.stringify([list, ...parts]), 'utf8').toString('base64url');
}

// A workflow id is at most 512 characters in a key; JSON escapes and base64 stay under this.
const MAX_CURSOR_LENGTH = 8192;
const Parts = z.array(z.string());

/** The parts after the list name, or null when the cursor isn't one this list issued. */
export function decodePageCursor(list: string, arity: number, cursor: string): string[] | null {
  if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const parsed = Parts.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (!parsed.success || parsed.data.length !== arity + 1 || parsed.data[0] !== list) return null;
    return parsed.data.slice(1);
  } catch {
    // Not JSON: the cursor was not one we issued.
    return null;
  }
}

import { z } from 'zod';

/**
 * The run list cursor (SAD 13.1.8): base64url of the JSON pair `[created_at, id]` of the last
 * row. Opaque to clients. `created_at` keeps Postgres's microseconds (D-170).
 */
export function encodeRunCursor(key: { readonly createdAt: string; readonly id: string }): string {
  return Buffer.from(JSON.stringify([key.createdAt, key.id]), 'utf8').toString('base64url');
}

const Pair = z.tuple([z.string(), z.string()]);
// A real cursor is under 120 characters; anything far longer is refused before decoding.
const MAX_CURSOR_LENGTH = 512;

/** The pair inside a cursor, or null when it isn't one of ours; the key itself is checked later. */
export function decodeRunCursor(cursor: string): { createdAt: string; id: string } | null {
  if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const parsed = Pair.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? { createdAt: parsed.data[0], id: parsed.data[1] } : null;
  } catch {
    // Not JSON: the cursor was not one we issued.
    return null;
  }
}

import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepErrorCode, StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailureOnce, sentRecord } from './http-call.js';

/** Where every sheets_append_row goes; the connection in `auth` must allow this origin (REQ-487). */
export const SHEETS_API_ORIGIN = 'https://sheets.googleapis.com';

/** Google's own limit on one cell's text. */
export const SHEETS_CELL_MAX = 50_000;

/** At most this many columns in one row; Sheets allows more, a workflow step shouldn't need them. */
export const SHEETS_COLUMNS_MAX = 200;

/** A column key: its letters, A to ZZ, so a row is at most 702 cells wide. */
export const SHEETS_COLUMN = /^[A-Z]{1,2}$/;

/** All of a row's text together; Google refuses far smaller requests than 200 full cells. */
export const SHEETS_ROW_MAX = 1_000_000;

/** Google's ids are base64url-ish; anything else would reshape the request path. */
export const SPREADSHEET_ID = /^[A-Za-z0-9_-]{10,200}$/;
const SHEET_MAX = 100;

/**
 * A tab title Sheets would refuse: empty, past 100 characters, or holding a control character.
 * Anything else is a valid title, and the range is URL-encoded whole.
 */
export function badTabName(name: string): boolean {
  if (name.trim() === '' || name.length > SHEET_MAX) return true;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

type Failed = Extract<StepResult, { kind: 'failed' }>;

function refused(code: StepErrorCode, message: string): Failed {
  return { kind: 'failed', class: 'permanent', error: { code, message } };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The opened credential: the worker swaps the reference for its header value before running. */
function authorization(auth: unknown): string | null {
  if (!isRecord(auth)) return null;
  for (const [name, value] of Object.entries(auth))
    if (name.toLowerCase() === 'authorization' && typeof value === 'string' && value !== '')
      return value;
  return null;
}

/** 'A' → 1, 'Z' → 26, 'AA' → 27: the column's position. */
export function columnNumber(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

type Cell = string | number | boolean;

/**
 * The row to append, from `columns` keyed by letter: gaps become empty cells, so a value lands in
 * the column it names. A string or a message naming what's wrong.
 */
export function rowFrom(
  columns: unknown,
): { ok: true; row: Cell[] } | { ok: false; message: string } {
  if (!isRecord(columns)) return { ok: false, message: 'columns is not an object' };
  const entries = Object.entries(columns);
  if (entries.length === 0) return { ok: false, message: 'columns is empty' };
  if (entries.length > SHEETS_COLUMNS_MAX)
    return { ok: false, message: `columns has more than ${String(SHEETS_COLUMNS_MAX)} keys` };
  const cells = new Map<number, Cell>();
  let size = 0;
  for (const [key, value] of entries) {
    if (!SHEETS_COLUMN.test(key))
      return { ok: false, message: `columns.${key} is not a column letter (A to ZZ)` };
    let cell: Cell;
    if (value === null || value === undefined) cell = '';
    else if (typeof value === 'string') cell = value;
    else if (typeof value === 'number' && Number.isFinite(value)) cell = value;
    else if (typeof value === 'boolean') cell = value;
    else return { ok: false, message: `columns.${key} is not text, a number or a boolean` };
    if (typeof cell === 'string' && cell.length > SHEETS_CELL_MAX)
      return {
        ok: false,
        message: `columns.${key} is over ${String(SHEETS_CELL_MAX)} characters`,
      };
    size += String(cell).length;
    if (size > SHEETS_ROW_MAX)
      return { ok: false, message: `the row is over ${String(SHEETS_ROW_MAX)} characters` };
    cells.set(columnNumber(key), cell);
  }
  const last = Math.max(...cells.keys());
  const row: Cell[] = [];
  for (let i = 1; i <= last; i += 1) row.push(cells.get(i) ?? '');
  return { ok: true, row };
}

const text = (value: unknown): string | null =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : value === undefined || value === null
        ? ''
        : null;

/**
 * Appends one row with values.append (REQ-487 part two, D-1536). Values go in RAW, so a value that
 * starts with "=" stays text and never becomes a formula. A side effect: Sheets keeps no key, so a
 * step reclaimed after dispatch appends the row again.
 */
export function sheetsAppendRowExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'sheets_append_row',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const id = text(step.input['spreadsheet_id']);
      if (id === null || !SPREADSHEET_ID.test(id.trim()))
        return refused('invalid_params', 'spreadsheet_id is not a Google spreadsheet id');
      const sheet = text(step.input['sheet']);
      if (sheet === null || badTabName(sheet))
        return refused('invalid_params', 'sheet is not a tab name Sheets accepts');
      const built = rowFrom(step.input['columns']);
      if (!built.ok) return refused('invalid_params', built.message);
      // A quoted tab name with its own quotes doubled, so any title reads as one tab.
      const range = `'${sheet.replaceAll("'", "''")}'!A1`;
      const url =
        `${SHEETS_API_ORIGIN}/v4/spreadsheets/${encodeURIComponent(id.trim())}` +
        `/values/${encodeURIComponent(range)}:append` +
        '?valueInputOption=RAW&insertDataOption=INSERT_ROWS';
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url,
            headers: { authorization: credential },
            body: { majorDimension: 'ROWS', values: [built.row] },
            ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
          },
          ctx.signal,
        );
        const body = response.body;
        const updates = isRecord(body) && isRecord(body['updates']) ? body['updates'] : null;
        const updatedRange = updates?.['updatedRange'];
        if (updates === null || typeof updatedRange !== 'string' || updatedRange === '')
          return {
            ...refused('upstream_invalid_response', 'Sheets answered without the updated range'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        const rows = updates['updatedRows'];
        return {
          kind: 'succeeded',
          output: {
            spreadsheet_id: id.trim(),
            updated_range: updatedRange,
            updated_rows: typeof rows === 'number' ? rows : 1,
          },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailureOnce(err);
      }
    },
  };
}

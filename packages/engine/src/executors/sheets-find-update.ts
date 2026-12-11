import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import {
  authorization,
  findLimit,
  FIRST_PARTY_ORIGINS,
  refused,
  scalarText,
} from './first-party.js';
import { isJsonObject } from '../json-object.js';
import { sendFailure, sentRecord } from './http-call.js';
import {
  badTabName,
  columnNumber,
  SHEETS_CELL_MAX,
  SHEETS_COLUMN,
  SHEETS_COLUMNS_MAX,
  SHEETS_ROW_MAX,
  SPREADSHEET_ID,
} from './sheets-append-row.js';

/** At most this many columns to match on, and rows to return. */
export const SHEETS_MATCH_MAX = 10;
export const SHEETS_FIND_MAX = 100;
/** A find reads this many rows from first_row; Sheets has no server-side filter on values. */
export const SHEETS_SCAN_ROWS = 1_000;
/** The last row Sheets can hold, so first_row and row stay inside a grid. */
export const SHEETS_ROW_LIMIT = 10_000_000;
const DEFAULT_LAST_COLUMN = 'Z';

type Cell = string | number | boolean;

/** 1 → 'A', 27 → 'AA': the column's letters. */
export function columnLetters(n: number): string {
  let letters = '';
  let rest = n;
  while (rest > 0) {
    const r = (rest - 1) % 26;
    letters = String.fromCharCode(65 + r) + letters;
    rest = Math.floor((rest - 1) / 26);
  }
  return letters;
}

/** A row number as Sheets counts them, from a literal or a rendered template. */
export function rowNumber(raw: unknown, fallback: number | null): number | null {
  if ((raw === undefined || raw === null || raw === '') && fallback !== null) return fallback;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^[1-9]\d{0,7}$/.test(text)) return null;
  const n = Number(text);
  return n <= SHEETS_ROW_LIMIT ? n : null;
}

/** The match's shape, which publish also checks: 1 to 10 column letters. */
export function sheetsMatchShapeProblem(match: unknown): string | null {
  if (!isJsonObject(match)) return 'match is not an object';
  const keys = Object.keys(match);
  if (keys.length === 0) return 'match is empty';
  if (keys.length > SHEETS_MATCH_MAX)
    return `match has more than ${String(SHEETS_MATCH_MAX)} columns`;
  for (const key of keys)
    if (!SHEETS_COLUMN.test(key))
      return `match.${key.slice(0, 40)} is not a column letter (A to ZZ)`;
  return null;
}

/** The match's columns and values, checked. Only a literal "" matches an empty cell. */
export function sheetsMatch(
  match: unknown,
): { ok: true; wanted: [number, Cell][] } | { ok: false; message: string } {
  const shape = sheetsMatchShapeProblem(match);
  if (shape !== null || !isJsonObject(match))
    return { ok: false, message: shape ?? 'match is not an object' };
  const wanted: [number, Cell][] = [];
  for (const [key, value] of Object.entries(match)) {
    const at = `match.${key}`;
    if (value === null || value === undefined)
      return { ok: false, message: `${at} is empty; use "" to match an empty cell` };
    if (typeof value === 'string') {
      if (value.length > SHEETS_CELL_MAX)
        return { ok: false, message: `${at} is over ${String(SHEETS_CELL_MAX)} characters` };
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return { ok: false, message: `${at} is not a finite number` };
    } else if (typeof value !== 'boolean')
      return { ok: false, message: `${at} is not text, a number or true/false` };
    wanted.push([columnNumber(key), value]);
  }
  return { ok: true, wanted };
}

function tabParts(
  step: PlannedStep,
): { ok: true; id: string; sheet: string } | { ok: false; result: StepResult } {
  const id = scalarText(step.input['spreadsheet_id'])?.trim() ?? null;
  if (id === null || !SPREADSHEET_ID.test(id))
    return {
      ok: false,
      result: refused('invalid_params', 'spreadsheet_id is not a Google spreadsheet id'),
    };
  const sheet = scalarText(step.input['sheet']);
  if (sheet === null || badTabName(sheet))
    return {
      ok: false,
      result: refused('invalid_params', 'sheet is not a tab name Sheets accepts'),
    };
  return { ok: true, id, sheet };
}

// A quoted tab name with its own quotes doubled, so any title reads as one tab.
const quotedTab = (sheet: string): string => `'${sheet.replaceAll("'", "''")}'`;

const spreadsheetUrl = (id: string): string =>
  `${FIRST_PARTY_ORIGINS.sheets_find_rows}/v4/spreadsheets/${encodeURIComponent(id)}`;

const GRID_FIELDS = 'sheets.properties(title,gridProperties.rowCount)';

/** The tab's row count from spreadsheets.get; null when no tab has that title, undefined when
 * the answer isn't the shape asked for. */
function gridRows(body: unknown, sheet: string): number | null | undefined {
  const sheets = isJsonObject(body) ? body['sheets'] : undefined;
  if (!Array.isArray(sheets)) return undefined;
  for (const item of sheets) {
    const props = isJsonObject(item) ? item['properties'] : undefined;
    if (!isJsonObject(props) || props['title'] !== sheet) continue;
    const grid = props['gridProperties'];
    const rows = isJsonObject(grid) ? grid['rowCount'] : undefined;
    return typeof rows === 'number' && Number.isInteger(rows) && rows >= 0 ? rows : undefined;
  }
  return null;
}

const isCell = (v: unknown): v is Cell =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/**
 * Lists the rows of a tab whose cells equal `match` (REQ-473 part five, D-1661). A read: no step
 * key, retried like any read. Sheets can't filter by value, so the step reads SHEETS_SCAN_ROWS rows
 * from first_row, as unformatted values, and compares every cell exactly. `truncated` says more
 * rows may match than are listed: more matched than `limit`, or the tab's grid goes on past the
 * block. It reads the grid's size first, since Sheets leaves blank rows at the end of a block out
 * of its answer and the answer alone can't tell a short tab from a gap.
 */
export function sheetsFindRowsExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'sheets_find_rows',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const parts = tabParts(step);
      if (!parts.ok) return parts.result;
      const match = sheetsMatch(step.input['match']);
      if (!match.ok) return refused('invalid_params', match.message);
      const limit = findLimit(step.input['limit'], SHEETS_FIND_MAX);
      if (limit === null)
        return refused(
          'invalid_params',
          `limit is not a whole number from 1 to ${String(SHEETS_FIND_MAX)}`,
        );
      const first = rowNumber(step.input['first_row'], 1);
      if (first === null) return refused('invalid_params', 'first_row is not a row number');
      const lastRaw = scalarText(step.input['last_column']);
      const last = lastRaw === null || lastRaw === '' ? DEFAULT_LAST_COLUMN : lastRaw;
      if (!SHEETS_COLUMN.test(last))
        return refused('invalid_params', 'last_column is not a column letter (A to ZZ)');
      const width = columnNumber(last);
      if (match.wanted.some(([column]) => column > width))
        return refused('invalid_params', `match names a column past last_column ${last}`);
      // Unformatted, so a number reads as a number and a currency cell as its amount.
      const query =
        'majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING';
      try {
        // The tab's grid size first: a few hundred bytes that say whether rows exist past the block.
        const sized = await deps.client.send(
          {
            method: 'GET',
            url: `${spreadsheetUrl(parts.id)}?fields=${encodeURIComponent(GRID_FIELDS)}`,
            headers: { authorization: credential },
          },
          ctx.signal,
        );
        const rowCount = gridRows(sized.body, parts.sheet);
        if (rowCount === undefined)
          return {
            ...refused(
              'upstream_invalid_response',
              'Sheets answered without the tabs and their sizes',
            ),
            attempts: [sentRecord(sized, 'upstream_invalid_response')],
          };
        if (rowCount === null)
          return {
            ...refused('invalid_params', 'the spreadsheet has no tab with that title'),
            attempts: [sentRecord(sized)],
          };
        if (first > rowCount)
          return {
            kind: 'succeeded',
            output: { rows: [], count: 0, truncated: false },
            next: nextOf(step),
            attempts: [sentRecord(sized)],
          };
        const end = Math.min(first + SHEETS_SCAN_ROWS - 1, rowCount);
        const range = `${quotedTab(parts.sheet)}!A${String(first)}:${last}${String(end)}`;
        const response = await deps.client.send(
          {
            method: 'GET',
            url: `${spreadsheetUrl(parts.id)}/values/${encodeURIComponent(range)}?${query}`,
            headers: { authorization: credential },
          },
          ctx.signal,
        );
        const body = response.body;
        if (!isJsonObject(body) || typeof body['range'] !== 'string')
          return {
            ...refused('upstream_invalid_response', 'Sheets answered without the range read'),
            attempts: [sentRecord(sized), sentRecord(response, 'upstream_invalid_response')],
          };
        // Sheets leaves values out for an empty range, and trailing empty cells out of each row.
        const values = body['values'] ?? [];
        if (!Array.isArray(values))
          return {
            ...refused('upstream_invalid_response', 'Sheets answered with values not a list'),
            attempts: [sentRecord(sized), sentRecord(response, 'upstream_invalid_response')],
          };
        const rows: unknown[] = [];
        let matched = 0;
        for (const [i, raw] of values.entries()) {
          const row: unknown[] = Array.isArray(raw) ? raw : [];
          const cellAt = (column: number): unknown => row[column - 1] ?? '';
          if (!match.wanted.every(([column, want]) => cellAt(column) === want)) continue;
          matched += 1;
          if (matched > limit) break;
          const cells: [string, Cell][] = [];
          for (const [c, cell] of row.entries())
            if (isCell(cell)) cells.push([columnLetters(c + 1), cell]);
          rows.push({ row: first + i, values: Object.fromEntries(cells) });
        }
        // Rows past the block exist whenever the grid goes on past it; blank ones may flag it too.
        const truncated = end < rowCount || matched > limit;
        return {
          kind: 'succeeded',
          output: { rows, count: rows.length, truncated },
          next: nextOf(step),
          attempts: [sentRecord(sized), sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

/**
 * Sets cells in one row (REQ-473 part five, D-1661) with values.batchUpdate, one range per column
 * so the cells between stay as they are. Values go in RAW, never as formulas. A side effect with
 * the step key, but writing the same values again leaves the same row, so a timeout or 5xx is
 * retried like any send, unlike the append.
 */
export function sheetsUpdateRowExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'sheets_update_row',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const parts = tabParts(step);
      if (!parts.ok) return parts.result;
      const row = rowNumber(step.input['row'], null);
      if (row === null) return refused('invalid_params', 'row is not a row number');
      const columns = step.input['columns'];
      if (!isJsonObject(columns)) return refused('invalid_params', 'columns is not an object');
      const entries = Object.entries(columns);
      if (entries.length === 0) return refused('invalid_params', 'columns is empty');
      if (entries.length > SHEETS_COLUMNS_MAX)
        return refused(
          'invalid_params',
          `columns has more than ${String(SHEETS_COLUMNS_MAX)} keys`,
        );
      const data: unknown[] = [];
      let size = 0;
      for (const [key, value] of entries) {
        if (!SHEETS_COLUMN.test(key))
          return refused(
            'invalid_params',
            `columns.${key.slice(0, 40)} is not a column letter (A to ZZ)`,
          );
        // null clears the cell, as in the append.
        const cell: unknown = value === null || value === undefined ? '' : value;
        if (!isCell(cell) || (typeof cell === 'number' && !Number.isFinite(cell)))
          return refused('invalid_params', `columns.${key} is not text, a number or a boolean`);
        if (typeof cell === 'string' && cell.length > SHEETS_CELL_MAX)
          return refused(
            'invalid_params',
            `columns.${key} is over ${String(SHEETS_CELL_MAX)} characters`,
          );
        size += String(cell).length;
        if (size > SHEETS_ROW_MAX)
          return refused('invalid_params', `the row is over ${String(SHEETS_ROW_MAX)} characters`);
        data.push({
          range: `${quotedTab(parts.sheet)}!${key}${String(row)}`,
          majorDimension: 'ROWS',
          values: [[cell]],
        });
      }
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url: `${spreadsheetUrl(parts.id)}/values:batchUpdate`,
            headers: { authorization: credential },
            body: { valueInputOption: 'RAW', data },
            ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
          },
          ctx.signal,
        );
        const body = response.body;
        const cells = isJsonObject(body) ? body['totalUpdatedCells'] : undefined;
        if (!isJsonObject(body) || typeof body['spreadsheetId'] !== 'string')
          return {
            ...refused('upstream_invalid_response', 'Sheets answered without the spreadsheet id'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        return {
          kind: 'succeeded',
          // proto3 JSON leaves a zero count out; read a missing one as 0 rather than fail.
          output: {
            spreadsheet_id: parts.id,
            row,
            updated_cells: typeof cells === 'number' ? cells : 0,
          },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

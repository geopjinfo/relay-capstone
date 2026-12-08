import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  columnLetters,
  rowNumber,
  sheetsFindRowsExecutor,
  sheetsUpdateRowExecutor,
} from '../../../src/executors/sheets-find-update.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { definitionConnectionNames } from '../../../src/secrets/connection-ref.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { FakeSideEffectClient } from '../../support/fake-side-effect-client.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const AUTH = { authorization: { $connection: 'google_sheets' } };
const SHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
const BASE = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`;

function definition(
  params: Record<string, unknown>,
  type = 'sheets_find_rows',
): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_sheets',
    name: 'Sheets',
    trigger: { type: 'manual' },
    entry: 'save',
    limits: { max_steps: 5 },
    nodes: [{ id: 'save', type, params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function planned(
  params: Record<string, unknown>,
  body: unknown = {},
  type = 'sheets_find_rows',
): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_1',
    definition: definition(params, type),
    catalog: pack,
    extension,
    stepsExecuted: 2,
    currentNodeId: 'save',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

// What the worker hands the executor once it has opened the connection.
const opened = (step: PlannedStep): PlannedStep => ({
  ...step,
  input: { ...step.input, auth: { authorization: 'Bearer ya29.test' } },
});

const read = (values: unknown[] | undefined, range = "'Leads'!A1:Z1000") => ({
  status: 200,
  body: { range, majorDimension: 'ROWS', ...(values === undefined ? {} : { values }) },
  replayed: false,
});
const grid = (rowCount: number, title = 'Leads') => ({
  status: 200,
  body: {
    sheets: [
      { properties: { title: 'Other', gridProperties: { rowCount: 5 } } },
      { properties: { title, gridProperties: { rowCount } } },
    ],
  },
  replayed: false,
});
const find = (match: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  spreadsheet_id: SHEET_ID,
  sheet: 'Leads',
  match,
  ...more,
});
const update = (columns: unknown, more: Record<string, unknown> = {}) => ({
  auth: AUTH,
  spreadsheet_id: SHEET_ID,
  sheet: 'Leads',
  row: '7',
  columns,
  ...more,
});

describe('sheets_find_rows step', () => {
  it('REQ-473: reads the tab unformatted and lists the rows whose cells equal the match, as a read with no step key', async () => {
    const step = planned(find({ B: '{{trigger.body.email}}', C: '{{trigger.body.score}}' }), {
      email: 'ada@example.com',
      score: 42,
    });
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    const client = new FakeSideEffectClient().answer(
      grid(1000),
      read([
        ['Name', 'Email', 'Score'],
        ['Ada', 'ada@example.com', 42, true],
        ['Bob', 'ADA@example.com', 42],
        [],
        ['Cy', 'ada@example.com', '42'],
      ]),
    );
    const result = await sheetsFindRowsExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests[0]?.url).toBe(
      `${BASE}?fields=${encodeURIComponent('sheets.properties(title,gridProperties.rowCount)')}`,
    );
    const sent = client.requests[1];
    expect(sent?.method).toBe('GET');
    expect(sent?.idempotencyKey).toBeUndefined();
    expect(sent?.headers).toEqual({ authorization: 'Bearer ya29.test' });
    const url = new URL(sent?.url ?? '');
    expect(decodeURIComponent(url.pathname)).toBe(
      `/v4/spreadsheets/${SHEET_ID}/values/'Leads'!A1:Z1000`,
    );
    expect(url.searchParams.get('valueRenderOption')).toBe('UNFORMATTED_VALUE');
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: {
        count: 1,
        truncated: false,
        rows: [{ row: 2, values: { A: 'Ada', B: 'ada@example.com', C: 42, D: true } }],
      },
    });
  });

  it('REQ-473: first_row and last_column set the scan, "" matches an empty or missing cell, and truncated says the grid goes on past the block', async () => {
    const values = Array.from({ length: 10 }, (_, i) => (i === 3 ? ['x'] : ['x', 'done']));
    // Sheets left the blank rows after row 11 out; the grid says the tab goes on to row 5000.
    const client = new FakeSideEffectClient().answer(grid(5000), read(values));
    const result = await sheetsFindRowsExecutor({ client }).execute(
      opened(planned(find({ A: 'x', B: '' }, { first_row: 2, last_column: 'D', limit: 5 }))),
      ctx,
    );
    const url = new URL(client.requests[1]?.url ?? '');
    expect(decodeURIComponent(url.pathname)).toBe(
      `/v4/spreadsheets/${SHEET_ID}/values/'Leads'!A2:D1001`,
    );
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { count: 1, truncated: true, rows: [{ row: 5, values: { A: 'x' } }] },
    });
  });

  it('REQ-473: near misses never use up the limit, and an empty tab lists nothing', async () => {
    const client = new FakeSideEffectClient().answer(
      grid(1000),
      read([['open'], ['Open '], [true], ['Open'], ['Open']]),
    );
    expect(
      await sheetsFindRowsExecutor({ client }).execute(
        opened(planned(find({ A: 'Open' }, { limit: 1 }))),
        ctx,
      ),
    ).toMatchObject({ output: { count: 1, truncated: true, rows: [{ row: 4 }] } });
    // A block that ends at the grid's last row has nothing past it to miss.
    const atEnd = new FakeSideEffectClient().answer(
      grid(1200),
      read(Array.from({ length: 1000 }, () => ['x'])),
    );
    expect(
      await sheetsFindRowsExecutor({ client: atEnd }).execute(
        opened(planned(find({ A: 'y' }, { first_row: 201 }))),
        ctx,
      ),
    ).toMatchObject({ output: { count: 0, truncated: false } });
    expect(decodeURIComponent(atEnd.requests[1]?.url ?? '')).toContain("'Leads'!A201:Z1200");
    const empty = await sheetsFindRowsExecutor({
      client: new FakeSideEffectClient().answer(grid(1000), read(undefined)),
    }).execute(opened(planned(find({ A: 'Open' }))), ctx);
    expect(empty).toMatchObject({ output: { count: 0, truncated: false, rows: [] } });
    // A first_row past the grid has no rows to read, so the block isn't asked for.
    const past = new FakeSideEffectClient().answer(grid(100));
    expect(
      await sheetsFindRowsExecutor({ client: past }).execute(
        opened(planned(find({ A: 'y' }, { first_row: 200 }))),
        ctx,
      ),
    ).toMatchObject({ kind: 'succeeded', output: { count: 0, truncated: false } });
    expect(past.requests).toHaveLength(1);
  });

  it('REQ-473: a bad match, scan or limit sends nothing, and a failed read is retried like any read', async () => {
    for (const [p, message] of [
      [find('A'), 'match is not an object'],
      [find({}), 'match is empty'],
      [find({ a: 1 }), 'not a column letter'],
      [
        find(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [columnLetters(i + 1), 1]))),
        'more than 10',
      ],
      [find({ A: '{{trigger.body.none}}' }), 'use "" to match an empty cell'],
      [find({ A: '{{trigger.body.obj}}' }), 'is not text, a number'],
      [find({ A: 'x'.repeat(50_001) }), 'over 50000'],
      [find({ A: 1 }, { limit: 0 }), 'limit is not'],
      [find({ A: 1 }, { first_row: '{{trigger.body.word}}' }), 'first_row'],
      [find({ A: 1 }, { last_column: 'a' }), 'last_column'],
      [find({ AB: 1 }), 'past last_column Z'],
      [find({ A: 1 }, { spreadsheet_id: 'x/../y' }), 'spreadsheet_id'],
      [find({ A: 1 }, { sheet: '{{trigger.body.ctl}}' }), 'sheet'],
    ] as const) {
      const client = new FakeSideEffectClient();
      const result = await sheetsFindRowsExecutor({ client }).execute(
        opened(planned(p, { none: null, obj: { a: 1 }, word: 'two', ctl: 'a\u0001b' })),
        ctx,
      );
      expect(result, message).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    const timeout = await sheetsFindRowsExecutor({
      client: new FakeSideEffectClient().answer(
        new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out'),
      ),
    }).execute(opened(planned(find({ A: 1 }))), ctx);
    expect(timeout).toMatchObject({ class: 'transient' });
  });

  it('REQ-473: no credential, or an answer without a range or with values not a list, fails loudly', async () => {
    const client = new FakeSideEffectClient();
    expect(
      await sheetsFindRowsExecutor({ client }).execute(planned(find({ A: 1 })), ctx),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(client.requests).toEqual([]);
    for (const body of ['x', { values: [] }, { range: 'r', values: 'x' }])
      expect(
        await sheetsFindRowsExecutor({
          client: new FakeSideEffectClient().answer(grid(1000), {
            status: 200,
            body,
            replayed: false,
          }),
        }).execute(opened(planned(find({ A: 1 }))), ctx),
      ).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    // The grid answer must name the tab with a row count; a missing tab is the author's mistake.
    for (const [body, code] of [
      ['x', 'upstream_invalid_response'],
      [{ sheets: [{ properties: { title: 'Leads' } }] }, 'upstream_invalid_response'],
      [{ sheets: ['x'] }, 'invalid_params'],
    ] as const)
      expect(
        await sheetsFindRowsExecutor({
          client: new FakeSideEffectClient().answer({ status: 200, body, replayed: false }),
        }).execute(opened(planned(find({ A: 1 }))), ctx),
      ).toMatchObject({ kind: 'failed', error: { code } });
    const renamed = await sheetsFindRowsExecutor({
      client: new FakeSideEffectClient().answer(grid(10, 'Renamed')),
    }).execute(opened(planned(find({ A: 1 }))), ctx);
    expect(renamed).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
    expect(renamed.kind === 'failed' ? renamed.error.message : '').toContain('no tab');
    // A row that isn't a list reads as empty, and odd cells are left out of the output.
    const odd = await sheetsFindRowsExecutor({
      client: new FakeSideEffectClient().answer(grid(1000), read(['x', ['', null, { a: 1 }, 'k']])),
    }).execute(opened(planned(find({ A: '' }))), ctx);
    expect(odd).toMatchObject({
      output: {
        count: 2,
        rows: [
          { row: 1, values: {} },
          { row: 2, values: { A: '', D: 'k' } },
        ],
      },
    });
  });

  it('REQ-473: row numbers and column letters round-trip', () => {
    expect([1, 26, 27, 52, 702].map(columnLetters)).toEqual(['A', 'Z', 'AA', 'AZ', 'ZZ']);
    expect(rowNumber('12', null)).toBe(12);
    expect(rowNumber(12, null)).toBe(12);
    expect(rowNumber(undefined, 1)).toBe(1);
    expect(rowNumber('', null)).toBeNull();
    expect(rowNumber('0', null)).toBeNull();
    expect(rowNumber('1.5', null)).toBeNull();
    expect(rowNumber(true, null)).toBeNull();
    expect(rowNumber('10000001', null)).toBeNull();
  });
});

describe('sheets_update_row step', () => {
  it('REQ-473: writes each named cell of one row as RAW with batchUpdate, as a side effect with the step key', async () => {
    const step = planned(
      update(
        { C: '{{trigger.body.status}}', E: 7, F: null, G: true },
        { row: '{{trigger.body.row}}' },
      ),
      { status: '=SUM(A1)', row: 12 },
      'sheets_update_row',
    );
    expect(step.isSideEffect).toBe(true);
    expect(step.idempotencyKey).toBe('run_1:3');
    const client = new FakeSideEffectClient().answer({
      status: 200,
      body: { spreadsheetId: SHEET_ID, totalUpdatedCells: 4 },
      replayed: false,
    });
    const result = await sheetsUpdateRowExecutor({ client }).execute(opened(step), ctx);
    expect(client.requests).toEqual([
      {
        method: 'POST',
        url: `${BASE}/values:batchUpdate`,
        headers: { authorization: 'Bearer ya29.test' },
        body: {
          valueInputOption: 'RAW',
          data: [
            { range: "'Leads'!C12", majorDimension: 'ROWS', values: [['=SUM(A1)']] },
            { range: "'Leads'!E12", majorDimension: 'ROWS', values: [[7]] },
            { range: "'Leads'!F12", majorDimension: 'ROWS', values: [['']] },
            { range: "'Leads'!G12", majorDimension: 'ROWS', values: [[true]] },
          ],
        },
        idempotencyKey: 'run_1:3',
      },
    ]);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: { spreadsheet_id: SHEET_ID, row: 12, updated_cells: 4 },
    });
  });

  it('REQ-473: writing the same values again is harmless, so a timeout or 5xx is retried', async () => {
    const run = async (err: UpstreamError) =>
      sheetsUpdateRowExecutor({ client: new FakeSideEffectClient().answer(err) }).execute(
        opened(planned(update({ A: 1 }), {}, 'sheets_update_row')),
        ctx,
      );
    expect(
      await run(new UpstreamError('upstream_timeout', 'transient', 'timed out')),
    ).toMatchObject({ class: 'transient' });
    expect(
      await run(new UpstreamError('upstream_http', 'transient', 'HTTP 502', { status: 502 })),
    ).toMatchObject({ class: 'transient' });
  });

  it('REQ-473: a bad row or cell sends nothing, and a bad answer fails loudly', async () => {
    for (const [p, message] of [
      [update({ A: 1 }, { row: '0' }), 'row is not'],
      [update('A'), 'columns is not an object'],
      [update({}), 'columns is empty'],
      [
        update(
          Object.fromEntries(Array.from({ length: 201 }, (_, i) => [columnLetters(i + 1), 1])),
        ),
        'more than 200',
      ],
      [update({ a: 1 }), 'not a column letter'],
      [update({ A: '{{trigger.body.obj}}' }), 'is not text, a number'],
      [update({ A: 'x'.repeat(50_001) }), 'over 50000'],
      [
        update(
          Object.fromEntries(
            Array.from({ length: 21 }, (_, i) => [columnLetters(i + 1), 'x'.repeat(50_000)]),
          ),
        ),
        'the row is over',
      ],
    ] as const) {
      const client = new FakeSideEffectClient();
      const result = await sheetsUpdateRowExecutor({ client }).execute(
        opened(planned(p, { obj: { a: 1 } }, 'sheets_update_row')),
        ctx,
      );
      expect(result, message).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
      expect(result.kind === 'failed' ? result.error.message : '').toContain(message);
      expect(client.requests).toEqual([]);
    }
    const step = planned(update({ A: 1 }), {}, 'sheets_update_row');
    expect(
      await sheetsUpdateRowExecutor({ client: new FakeSideEffectClient() }).execute(step, ctx),
    ).toMatchObject({ kind: 'failed', error: { code: 'connection_unusable' } });
    expect(
      await sheetsUpdateRowExecutor({ client: new FakeSideEffectClient() }).execute(
        { ...opened(step), input: { ...opened(step).input, sheet: [] } },
        ctx,
      ),
    ).toMatchObject({ kind: 'failed', error: { code: 'invalid_params' } });
    for (const body of ['x', {}])
      expect(
        await sheetsUpdateRowExecutor({
          client: new FakeSideEffectClient().answer({ status: 200, body, replayed: false }),
        }).execute(opened(step), ctx),
      ).toMatchObject({ kind: 'failed', error: { code: 'upstream_invalid_response' } });
    // Sheets leaves the count out when nothing changed; a step without a key sends none.
    const keyless = new FakeSideEffectClient().answer({
      status: 200,
      body: { spreadsheetId: SHEET_ID },
      replayed: false,
    });
    expect(
      await sheetsUpdateRowExecutor({ client: keyless }).execute(
        { ...opened(step), idempotencyKey: null },
        ctx,
      ),
    ).toMatchObject({ output: { updated_cells: 0 } });
    expect(keyless.requests[0]?.idempotencyKey).toBeUndefined();
  });
});

describe('sheets find and update publish checks', () => {
  const errors = (p: Record<string, unknown>, type: string) => {
    const res = validateDefinition(definition(p, type), pack, { extension, connections: true });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path, e.message]);
  };
  const paths = (p: Record<string, unknown>, type: string) => errors(p, type).map((e) => e[1]);

  it('REQ-473: publish checks the match, the scan, the limit, the row, the ids and the credential', () => {
    expect(
      errors(
        find({ B: '{{trigger.body.e}}', C: true }, { limit: 20, first_row: 2, last_column: 'F' }),
        'sheets_find_rows',
      ),
    ).toEqual([]);
    expect(paths(find({ b: 1 }), 'sheets_find_rows')).toEqual(['nodes.0.params.match']);
    expect(paths(find({ A: [1] }), 'sheets_find_rows')).toEqual(['nodes.0.params.match.A']);
    expect(paths(find({ A: null }), 'sheets_find_rows')).toEqual(['nodes.0.params.match.A']);
    expect(paths(find({ AB: 1 }), 'sheets_find_rows')).toEqual(['nodes.0.params.match.AB']);
    expect(errors(find({ AB: 1 }, { last_column: 'AC' }), 'sheets_find_rows')).toEqual([]);
    expect(paths(find({ A: 1 }, { limit: 101 }), 'sheets_find_rows')).toEqual([
      'nodes.0.params.limit',
    ]);
    expect(paths(find({ A: 1 }, { first_row: 0 }), 'sheets_find_rows')).toEqual([
      'nodes.0.params.first_row',
    ]);
    expect(paths(find({ A: 1 }, { last_column: 'AAA' }), 'sheets_find_rows')).toEqual([
      'nodes.0.params.last_column',
    ]);
    expect(paths(find({ A: 1 }, { spreadsheet_id: 'x' }), 'sheets_find_rows')).toEqual([
      'nodes.0.params.spreadsheet_id',
    ]);
    expect(errors(update({ A: 1 }), 'sheets_update_row')).toEqual([]);
    expect(errors(update({ A: 1 }, { row: '{{trigger.body.row}}' }), 'sheets_update_row')).toEqual(
      [],
    );
    expect(paths(update({ A: 1 }, { row: '0' }), 'sheets_update_row')).toEqual([
      'nodes.0.params.row',
    ]);
    expect(paths(update({ a: 1 }), 'sheets_update_row')).toEqual(['nodes.0.params.columns.a']);
    expect(
      paths({ ...update({ A: 1 }), auth: { authorization: 'Bearer x' } }, 'sheets_update_row'),
    ).toEqual(['nodes.0.params.auth.authorization']);
  });

  it('REQ-473: a run pins the connection and needs the sheets_find_update_steps feature', () => {
    for (const [p, type] of [
      [find({ A: 1 }), 'sheets_find_rows'],
      [update({ A: 1 }), 'sheets_update_row'],
    ] as const) {
      const def = definition(p, type);
      expect(definitionConnectionNames(def)).toEqual(['google_sheets']);
      expect(requiredFeatures({ snapshot: def })).toContain('sheets_find_update_steps');
    }
  });
});

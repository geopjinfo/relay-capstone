import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTOR_TYPES,
  AUDIT_AREAS,
  AUDIT_CHANNELS,
  AUDIT_OUTCOMES,
  AuditEvent,
} from '@relay/contract';
import { AUDIT_CSV_COLUMNS, csvCell, toCsv, toJsonl } from '../../../src/lib/audit-export.js';

const event = (over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: '7',
  occurred_at: '2026-11-30T10:00:00.000001Z',
  actor_type: 'user',
  actor_id: 'usr_1',
  channel: 'console',
  area: 'workflows',
  action: 'published',
  target_type: 'workflow',
  target_id: 'wf_a',
  outcome: 'success',
  summary: { before: { status: 'draft' }, after: { status: 'published' } },
  request_id: 'req-1',
  trace_id: null,
  sealed: true,
  ...over,
});

describe('audit export', () => {
  it('REQ-215b: a CSV cell is quoted when it must be, and a formula never runs', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(true)).toBe('true');
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    // A quoted cell starts with the quote, then the guard.
    for (const lead of ['=', '+', '-', '@', '\t', '\r'])
      expect(csvCell(`${lead}SUM(A1)`).replace(/^"/, ''), JSON.stringify(lead)).toMatch(/^'/);
    expect(csvCell('  =1+1')).toBe("'  =1+1");
    expect(csvCell('a = b')).toBe('a = b');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
  });

  it('REQ-215b: the CSV has a header and one CRLF line per event, the summary as JSON', () => {
    const csv = toCsv([event(), event({ id: '8', target_id: '=cmd', actor_id: null })]);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(','));
    expect(lines[1]).toBe(
      '7,2026-11-30T10:00:00.000001Z,user,usr_1,console,workflows,published,workflow,wf_a,success,"{""before"":{""status"":""draft""},""after"":{""status"":""published""}}",req-1,,true',
    );
    expect(lines[2]).toContain(",'=cmd,");
    expect(lines.at(-1)).toBe('');
    expect(toCsv([])).toBe(`${AUDIT_CSV_COLUMNS.join(',')}\r\n`);
  });

  it('REQ-215b: JSONL is one event object per line, each the list’s wire shape', () => {
    const body = toJsonl([event(), event({ id: '8' })]);
    const lines = body.split('\n');
    expect(lines).toHaveLength(3);
    expect(AuditEvent.parse(JSON.parse(lines[0] ?? ''))).toEqual(event());
    expect(toJsonl([])).toBe('');
  });

  it("REQ-215b: the contract's actor types, channels, areas and outcomes are the table's CHECKs", () => {
    const sql = readFileSync(
      new URL('../../../../../packages/db/migrations/0020_audit_events.sql', import.meta.url),
      'utf8',
    );
    const listOf = (column: string): string[] => {
      const m = new RegExp(`${column} text NOT NULL CHECK \\(${column} IN \\(([^)]+)\\)`).exec(sql);
      return m?.[1]?.match(/'[^']+'/g)?.map((s) => s.slice(1, -1)) ?? [];
    };
    expect(listOf('actor_type')).toEqual([...AUDIT_ACTOR_TYPES]);
    expect(listOf('channel')).toEqual([...AUDIT_CHANNELS]);
    expect(listOf('area')).toEqual([...AUDIT_AREAS]);
    expect(listOf('outcome')).toEqual([...AUDIT_OUTCOMES]);
  });
});

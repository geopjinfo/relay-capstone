import {
  AUDIT_ACTOR_TYPES,
  AUDIT_AREAS,
  AUDIT_CHANNELS,
  AUDIT_EXPORT_MAX,
  AUDIT_OUTCOMES,
  type AuditEvent,
} from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTOR_FILTERS,
  AUDIT_AREA_FILTERS,
  AUDIT_CHANNEL_FILTERS,
  AUDIT_EXPORT_LIMIT,
  AUDIT_OUTCOME_FILTERS,
  auditFilterSearch,
  isAuditFiltered,
  parseAuditFilter,
} from '../../../src/app/audit-filter.js';
import { titleFor } from '../../../src/app/page-title.js';
import { summaryDiff } from '../../../src/components/audit-detail.js';
import { targetHref } from '../../../src/components/audit-table.js';

const event = (over: Partial<AuditEvent>): AuditEvent => ({
  id: '1',
  occurred_at: '2026-11-30T10:00:00.000000Z',
  actor_type: 'user',
  actor_id: 'usr_1',
  channel: 'console',
  area: 'workflows',
  action: 'published',
  target_type: 'workflow',
  target_id: 'wf_a',
  outcome: 'success',
  summary: {},
  request_id: null,
  trace_id: null,
  sealed: true,
  ...over,
});

describe('audit filter', () => {
  it('REQ-257: the console lists every area, outcome, channel and actor the contract has', () => {
    expect([...AUDIT_AREA_FILTERS]).toEqual([...AUDIT_AREAS]);
    expect([...AUDIT_OUTCOME_FILTERS]).toEqual([...AUDIT_OUTCOMES]);
    expect([...AUDIT_CHANNEL_FILTERS]).toEqual([...AUDIT_CHANNELS]);
    expect([...AUDIT_ACTOR_FILTERS]).toEqual([...AUDIT_ACTOR_TYPES]);
    expect(AUDIT_EXPORT_LIMIT).toBe(AUDIT_EXPORT_MAX);
  });

  it('REQ-257: unknown values are dropped and a filter round-trips through the URL', () => {
    const filter = parseAuditFilter({
      area: 'secrets',
      outcome: 'maybe',
      actor: 'api_key',
      range: '7d',
      target: 'wf_a',
      event: '0',
    });
    expect(filter).toEqual({
      area: 'secrets',
      outcome: null,
      channel: null,
      actorType: 'api_key',
      range: '7d',
      target: 'wf_a',
      event: null,
    });
    expect(parseAuditFilter(auditFilterSearch(filter))).toEqual(filter);
    expect(parseAuditFilter({ target: 'x'.repeat(256) }).target).toBeNull();
    expect(isAuditFiltered(parseAuditFilter({ event: '5' }))).toBe(false);
  });

  it('REQ-257: the diff has one row per field, marking what changed, added or removed', () => {
    expect(
      summaryDiff({ before: { name: 'a', on: true }, after: { name: 'b', on: true, new: 1 } }),
    ).toEqual([
      { field: 'name', before: 'a', after: 'b', changed: true },
      { field: 'new', before: undefined, after: 1, changed: true },
      { field: 'on', before: true, after: true, changed: false },
    ]);
    expect(summaryDiff({ reason: 'x' })).toEqual([]);
  });

  it('REQ-257: an event links to its workflow or run, and nothing else', () => {
    expect(targetHref(event({}))).toBe('#/workflows/wf_a');
    expect(targetHref(event({ target_type: 'run', target_id: 'run_1' }))).toBe('#/runs/run_1');
    expect(targetHref(event({ target_type: 'api_key', target_id: 'key_1' }))).toBeNull();
    expect(targetHref(event({ target_type: null, target_id: null }))).toBeNull();
    expect(titleFor({ name: 'audit' })).toBe('Audit log · Relay');
  });
});

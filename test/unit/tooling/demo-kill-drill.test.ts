import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  edgeUrl,
  pressOutcome,
  settled,
  verdict,
  waitAfter,
} from '../../../scripts/demo-kill-drill-plan.mjs';

// REQ-490: the demo kill-and-resume drill's decisions, checked without a stack.

describe('demo kill drill', () => {
  it('REQ-490: a press counts only when the controller accepted it, and waits out the gap or a run between steps', () => {
    expect(pressOutcome(202, undefined)).toBe('killed');
    expect(pressOutcome(409, 'not_leased')).toBe('retry');
    expect(pressOutcome(429, 'too_soon')).toBe('retry');
    expect(pressOutcome(409, 'worker_not_killable')).toBe('fail');
    expect(pressOutcome(502, 'gate_failed')).toBe('fail');
    expect(pressOutcome(404, 'not_found')).toBe('fail');
    expect(waitAfter(429, '21')).toBe(21);
    expect(waitAfter(429, '600')).toBe(60);
    expect(waitAfter(429, null)).toBe(1);
    expect(waitAfter(409, null)).toBe(1);
  });

  it('REQ-490: passes only a succeeded run with every kill landed and no new duplicate in the ledger', () => {
    const clean = { duplicates: 0 };
    expect(
      verdict({ status: 'succeeded', kills: 2, wanted: 2, before: clean, after: clean }),
    ).toEqual({ pass: true, reasons: [] });
    expect(
      verdict({
        status: 'succeeded',
        kills: 2,
        wanted: 2,
        before: clean,
        after: { duplicates: 1 },
      }),
    ).toEqual({ pass: false, reasons: ['1 duplicate side effects'] });
    // A duplicate from before the drill isn't the drill's.
    expect(
      verdict({
        status: 'succeeded',
        kills: 1,
        wanted: 1,
        before: { duplicates: 3 },
        after: { duplicates: 3 },
      }).pass,
    ).toBe(true);
    expect(
      verdict({ status: 'failed', kills: 1, wanted: 2, before: clean, after: null }).reasons,
    ).toEqual([
      'run ended failed',
      '1 of 2 kills landed',
      'no duplicate count from /chaos/demo/stats',
    ]);
  });

  it('REQ-490: on a stack the drill started, the duplicate counter must read 0, and the counts must settle before the verdict', () => {
    const three = { duplicates: 3 };
    expect(
      verdict({
        status: 'succeeded',
        kills: 1,
        wanted: 1,
        before: three,
        after: three,
        fresh: true,
      }).reasons,
    ).toEqual(['3 duplicate side effects on a fresh stack']);
    const counts = { executed: 3, replayed: 2, duplicates: 0 };
    expect(settled(null, counts)).toBe(false);
    expect(settled(counts, { ...counts })).toBe(true);
    expect(settled(counts, { ...counts, replayed: 3 })).toBe(false);
    expect(settled({}, {})).toBe(false);
  });

  it('REQ-490: pnpm drill:demo-kill runs the drill through the edge, as a visitor', () => {
    const pkg: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg).toMatchObject({
      scripts: { 'drill:demo-kill': 'node scripts/demo-kill-drill.mjs' },
    });
    const script = readFileSync('scripts/demo-kill-drill.mjs', 'utf8');
    expect(script).toContain("'/demo/visitors'");
    expect(script).toContain('/chaos/demo/runs/${runId}/kill-worker');
    // A visitor token only: the drill never uses the operator's chaos token on a route.
    expect(script).not.toMatch(/Bearer \$\{[^}]*CHAOS/);
  });

  it('D-1922: calls keep the edge address path prefix, and counts that never settle fail the drill', () => {
    expect(edgeUrl('https://demo.example/trial', '/chaos/demo/stats').href).toBe(
      'https://demo.example/trial/chaos/demo/stats',
    );
    expect(edgeUrl('https://demo.example/trial/', '/demo/runs').href).toBe(
      'https://demo.example/trial/demo/runs',
    );
    expect(edgeUrl('http://127.0.0.1:8088', '/demo/runs').href).toBe(
      'http://127.0.0.1:8088/demo/runs',
    );
    const clean = { duplicates: 0 };
    const moving = verdict({
      status: 'succeeded',
      kills: 2,
      wanted: 2,
      before: clean,
      after: clean,
      steady: false,
    });
    expect(moving.pass).toBe(false);
    expect(moving.reasons).toContain('ledger counts from /chaos/demo/stats never settled');
  });
});

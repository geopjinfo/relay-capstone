import { describe, expect, it } from 'vitest';
import { checkGateLog, releaseNotes, unreleased } from '../../../scripts/release-notes.mjs';

// REQ-375: release notes come only from a passing gate log with zero duplicates.

const DRILLS = [
  '  pass  kill -9 during pack_delay: succeeded, resume_at unchanged, executed 4, replays 0, duplicates 0',
  '  pass  two workers, 20 runs: 20/20 succeeded, 2 workers claimed, reclaims 0, executed 60, duplicates 0',
  '  skip  schedule occurrences: RELAY_SCHEDULES is off under this profile',
];

function gateLog(over: { drills?: string[]; tail?: string; extra?: string } = {}): string {
  const drills = over.drills ?? DRILLS;
  return [
    '==> gate: test:graded',
    over.extra ?? 'PASS: every side effect executed exactly once.',
    'gate drills',
    ...drills,
    '',
    'gate:graded results',
    '  pass  test:graded',
    '  pass  live drills',
    ...drills,
    over.tail ?? 'gate:graded passed',
  ].join('\n');
}

const CHANGELOG = `# Changelog

## [Unreleased]

### Added
- System health (REQ-375).

## [1.0.0] - 2026-11-28
- Old.
`;

describe('release notes (REQ-375)', () => {
  it('REQ-375: a passing log yields notes with the unreleased changes, the commit and each drill once', () => {
    const res = releaseNotes({ changelog: CHANGELOG, gateLog: gateLog(), commit: 'abc1234' });
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Commit: abc1234');
    expect(res.text).toContain('- System health (REQ-375).');
    expect(res.text).not.toContain('Old.');
    expect(res.text.match(/kill -9 during pack_delay/g)).toHaveLength(1);
    expect(res.text).toContain('- two workers, 20 runs: 20/20 succeeded');
    expect(res.text).not.toContain('schedule occurrences');
  });

  it('REQ-375: refuses a log without "gate:graded passed"', () => {
    const res = checkGateLog(gateLog({ tail: 'gate:graded FAILED' }));
    expect(res.ok).toBe(false);
    expect(res.problems).toContain('the log has no "gate:graded passed"');
  });

  it('REQ-375: refuses a log missing a required drill line, or with a failed drill', () => {
    const missing = checkGateLog(gateLog({ drills: [DRILLS[0] ?? ''] }));
    expect(missing.problems).toEqual(['no passing "two workers, 20 runs" drill line']);
    const failed = checkGateLog(
      gateLog({ drills: [DRILLS[0] ?? '', '  FAIL  two workers, 20 runs: 19/20 succeeded'] }),
    );
    expect(failed.ok).toBe(false);
    expect(failed.problems).toContain('failed: two workers, 20 runs: 19/20 succeeded');
  });

  it('REQ-375: refuses any duplicate count above zero, the duplication check included', () => {
    const drills = [DRILLS[0] ?? '', DRILLS[1]?.replace('duplicates 0', 'duplicates 2') ?? ''];
    expect(checkGateLog(gateLog({ drills })).problems).toContain('duplicates 2 in the gate log');
    const dupCheck = checkGateLog(gateLog({ extra: 'FAIL: 1 duplicated side effect(s):' }));
    expect(dupCheck.problems).toEqual(['duplication check: 1 duplicated side effect(s)']);
    expect(
      releaseNotes({ changelog: CHANGELOG, gateLog: gateLog({ drills }), commit: 'x' }),
    ).toMatchObject({ ok: false, text: '' });
  });

  it('REQ-375: needs an [Unreleased] section', () => {
    expect(() => unreleased('# Changelog\n')).toThrow(/no \[Unreleased\]/);
  });
});

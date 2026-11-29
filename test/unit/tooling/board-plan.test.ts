import { describe, expect, it } from 'vitest';
import { boardIssues, finishedIds, parsePlan, shortTitle } from '../../../scripts/board-plan.mjs';

const PLAN = `# Plan

## 3. Milestones
| REQ | not a gate table |
|---|---|
| REQ-100 | ignored, outside section 4 gates |

## 4. Requirements

### G0 Baseline

| REQ | Title | Pri | Size | GR | Depends |
|---|---|---|---|---|---|
| REQ-200 | \`pnpm gate:graded\` as one command | Must | S | | v1.0-graded tag |
| REQ-209b | Upper bound on \`delay.seconds\` | Must | S | GR | |

### G1 Identity and access

| REQ | Title | Pri | Size | GR | Depends |
|---|---|---|---|---|---|
| REQ-210 | Workspaces: one default | Must | L | GR | REQ-201 |

#### Audit event catalog (REQ-215)

| Event | Written by |
|---|---|
| login | api |

| REQ | Title | Pri | Size | GR | Depends |
|---|---|---|---|---|---|
| REQ-215 | Append-only audit events | Must | M | | REQ-210 |

### G7 Brand

#### G7a Brand and design system

| REQ | Title | Detail | Pri | Size | GR | Depends |
|---|---|---|---|---|---|---|
| REQ-500 | Tokens | long detail | Should | S | | |

#### G7g Gaps

| REQ | Title (from) | Acceptance (one line) | Pri | Size | GR | Depends |
|---|---|---|---|---|---|---|
| REQ-368 | Impact preview (P1) | lists \\| buttons | Must | S | no | REQ-230 |
| REQ-530 | Usage API | \`group_by=key\\|model\` | Must | S | no | REQ-529 |

## 5. Real model
| REQ-999 | after the gates | Must | S | | |
`;

const TRACE = [
  '| REQ-200 | t | v2 Must | A | v2 G0 | S | m | unit | test/a.test.ts | none | done |',
  '| REQ-209b | t | v2 Must | A | v2 G0 | S | m | unit | none | x | not built |',
].join('\n');

describe('board plan', () => {
  it('REQ-576: reads each gate and its REQ rows by column name, G7 sub-gates as gates of their own', () => {
    const gates = parsePlan(PLAN);
    expect(gates.map((g) => [g.id, g.reqs.map((r) => r.id)])).toEqual([
      ['G0', ['REQ-200', 'REQ-209b']],
      ['G1', ['REQ-210', 'REQ-215']],
      ['G7a', ['REQ-500']],
      ['G7g', ['REQ-368', 'REQ-530']],
    ]);
    expect(gates[0]?.reqs[1]).toEqual({
      id: 'REQ-209b',
      title: 'Upper bound on `delay.seconds`',
      pri: 'Must',
      size: 'S',
      gr: true,
      deps: '',
    });
    expect(gates[2]?.reqs[0]).toMatchObject({ pri: 'Should', size: 'S', gr: false });
  });

  it('REQ-576: finds a column by its first word and keeps an escaped pipe inside its cell', () => {
    const g7g = parsePlan(PLAN)[3];
    expect(g7g?.reqs.map((r) => [r.title, r.pri, r.size, r.deps])).toEqual([
      ['Impact preview (P1)', 'Must', 'S', 'REQ-230'],
      ['Usage API', 'Must', 'S', 'REQ-529'],
    ]);
  });

  it('REQ-576: one parent issue per gate, labelled by gate, with a box ticked per finished REQ', () => {
    const issues = boardIssues(parsePlan(PLAN), finishedIds(TRACE));
    expect(issues.map((i) => [i.kind, i.title, i.labels])).toEqual([
      ['gate', 'G0 Baseline', ['gate:G0', 'v2']],
      ['gate', 'G1 Identity and access', ['gate:G1', 'v2']],
      ['gate', 'G7a Brand and design system', ['gate:G7a', 'v2']],
      ['gate', 'G7g Gaps', ['gate:G7g', 'v2']],
    ]);
    const g0 = issues[0]?.body ?? '';
    expect(g0).toContain('1 of 2 done.');
    expect(g0).toContain('- [x] REQ-200 `pnpm gate:graded` as one command (Must, S)');
    expect(g0).toContain('- [ ] REQ-209b Upper bound on `delay.seconds` (Must, S, graded risk)');
  });

  it('REQ-576: --gate adds one issue per REQ of that gate, labelled by gate and priority, closed if done', () => {
    const issues = boardIssues(parsePlan(PLAN), finishedIds(TRACE), 'G0').filter(
      (i) => i.kind === 'req',
    );
    expect(issues.map((i) => [i.title, i.labels, i.state])).toEqual([
      ['REQ-200 pnpm gate:graded as one command', ['gate:G0', 'priority:Must', 'v2'], 'closed'],
      [
        'REQ-209b Upper bound on delay.seconds',
        ['gate:G0', 'priority:Must', 'graded-risk', 'v2'],
        'open',
      ],
    ]);
    expect(issues[0]?.body).toContain('Depends on: v1.0-graded tag.');
    expect(() => boardIssues(parsePlan(PLAN), new Set(), 'G99')).toThrow(/no gate G99/);
  });

  it('REQ-576: issue titles stop at the first clause and near 100 characters, on a word', () => {
    expect(shortTitle('Workspaces: one default')).toBe('Workspaces');
    const long = `${'word '.repeat(30)}end`;
    const t = shortTitle(long);
    expect(t.endsWith('...')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(103);
    expect(t).not.toMatch(/ \.\.\.$/);
  });
});

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../../console/src/copy/copy.js';
import {
  START,
  beatsOf,
  canRestart,
  skippedNodes,
  step,
  transcriptOf,
  type Beat,
  type DemoRun,
  type PlayerAction,
  type PlayerState,
} from '../../src/demo/model.js';
import { EXPENSE_RUN } from '../../src/demo/expense-run.js';
import { demoDefinition, recordDemo } from '../support/record-demo.js';

const fixturePath = fileURLToPath(new URL('../../src/demo/expense-run.ts', import.meta.url));
const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');

const fixture = (): DemoRun => EXPENSE_RUN;

function play(actions: readonly PlayerAction[], beats: readonly Beat[]): PlayerState {
  return actions.reduce((state, action) => step(state, action, beats), START);
}

const ticks = (n: number): PlayerAction[] => Array.from({ length: n }, () => 'tick' as const);

describe('live run demo (REQ-392)', () => {
  it('REQ-392: the fixture is a recorded simulator run of the seeded expense template', async () => {
    const recorded = await recordDemo();
    // `pnpm --filter @relay/site demo:record` writes it again after the template changes.
    if (process.env['RELAY_RECORD_DEMO'] === '1') {
      writeFileSync(
        fixturePath,
        `import type { DemoRun } from './model.js';\n\n/** Recorded by \`pnpm --filter @relay/site demo:record\` (REQ-392); do not edit by hand. */\nexport const EXPENSE_RUN: DemoRun = ${JSON.stringify(recorded, null, 2)};\n`,
      );
      return;
    }
    expect(fixture()).toEqual(recorded);
    expect(recorded.events.at(-1)).toEqual({ kind: 'end', status: 'succeeded', steps: 3 });
  });

  it('REQ-392: the drawn DAG has every node and edge of the template, nothing else', () => {
    const definition = demoDefinition();
    const drawn = [...html.matchAll(/data-node="([^"]+)"/g)].map((m) => m[1]);
    expect(drawn.sort()).toEqual(definition.nodes.map((n) => n.id).sort());
    const edges = [...html.matchAll(/data-edge="([^"]+)"/g)].map((m) => m[1]).sort();
    const expected = definition.nodes
      .flatMap((n) => {
        const node: Record<string, unknown> = n;
        return ['next', 'on_true', 'on_false']
          .map((k) => node[k])
          .filter((to): to is string => typeof to === 'string')
          .map((to) => `${n.id}>${to}`);
      })
      .sort();
    expect(edges).toEqual(expected);
    expect(
      skippedNodes(
        fixture(),
        drawn.filter((d): d is string => d !== undefined),
      ),
    ).toEqual(['auto_ok']);
  });

  it('REQ-392: without the script the page lists the whole recorded transcript', () => {
    const beats = beatsOf(fixture());
    const section = /<section class="demo"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    const listed = [...section.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) =>
      (m[1] ?? '').replace(/\s+/g, ' ').trim(),
    );
    expect(listed).toEqual(transcriptOf(play(['play', ...ticks(beats.length)], beats), beats));
    // Every reached node is drawn finished and the branch not taken greyed.
    const states: Record<string, string> = {};
    for (const m of section.matchAll(/data-node="([^"]+)" data-state="([^"]+)"/g))
      states[m[1] ?? ''] = m[2] ?? '';
    expect(states).toEqual({
      is_large: 'done',
      finance_gate: 'done',
      approved_notice: 'done',
      auto_ok: 'skipped',
    });
  });

  it('REQ-392: plays the steps in order, waits at the approval gate and ends succeeded', () => {
    const beats = beatsOf(fixture());
    const end = play(['play', ...ticks(beats.length + 3)], beats);
    expect(end.live).toBe(false);
    expect(transcriptOf(end, beats)).toEqual([
      'A $125 expense for Train fare arrives on the webhook.',
      'Step 1, is_large starts.',
      'Step 1, is_large: $125 is over the limit, so it goes to finance_gate.',
      'Step 2, finance_gate, waits for an approval. Nothing runs until someone decides.',
      'Step 2, finance_gate starts.',
      'Step 2, finance_gate: approved, so the run moves on.',
      'Step 3, approved_notice starts.',
      'Step 3, approved_notice: the email goes to the mail service with key {run_id}:3.',
      'The run succeeded after 3 steps.',
    ]);
    expect(play(['play', 'tick', 'pause', 'tick', 'tick'], beats).shown).toBe(1);
  });

  it('REQ-392: Restart worker picks the run up at step 3, and nothing was sent twice', () => {
    const beats = beatsOf(fixture());
    const atEmail = beats.findIndex((b) => b.seq === 3) + 1;
    const stopped = play(['play', ...ticks(atEmail), 'restart'], beats);
    expect(stopped.restartedAt).toBe(3);
    expect(canRestart(stopped, beats)).toBe(false);
    const end = play(['play', ...ticks(atEmail), 'restart', ...ticks(beats.length)], beats);
    const lines = transcriptOf(end, beats);
    expect(lines.filter((l) => l === 'Step 3, approved_notice starts.')).toHaveLength(2);
    expect(lines).toContain(
      'Another worker claims the run and picks up at step 3, from the last checkpoint.',
    );
    expect(lines.at(-1)).toMatch(/^Nothing was sent twice/);
    expect(lines.filter((l) => l.includes('{run_id}:3'))).toHaveLength(1);
    // Not before the run starts, not after it ends, not while paused, not on a finished step.
    expect(canRestart(START, beats)).toBe(false);
    expect(canRestart(play(['play', ...ticks(atEmail), 'pause'], beats), beats)).toBe(false);
    const afterEmail = play(['play', ...ticks(atEmail + 1)], beats);
    expect(beats[afterEmail.shown - 1]?.state).toBe('done');
    expect(canRestart(afterEmail, beats)).toBe(false);
    expect(step(afterEmail, 'restart', beats)).toEqual(afterEmail);
    expect(canRestart(end, beats)).toBe(false);
    expect(play(['replay'], beats)).toEqual({ ...START, live: true });
  });

  it('REQ-392: every transcript line passes the brand claims check', () => {
    const beats = beatsOf(fixture());
    const atApproval = beats.findIndex((b) => b.state === 'waiting') + 1;
    const end = play(['play', ...ticks(atApproval), 'restart', ...ticks(beats.length)], beats);
    const lines = transcriptOf(end, beats);
    expect(lines).toContain(
      'Another worker claims the run and picks up at step 2, from the last checkpoint.',
    );
    // The wait is picked up as a wait, and no key is claimed for a step that had none.
    expect(lines.filter((l) => l.includes('waits for an approval'))).toHaveLength(2);
    expect(lines.at(-1)).toBe(
      'Nothing was sent twice: the worker stopped before any step had sent anything.',
    );
    expect(lines.flatMap((l) => claimProblems(l))).toEqual([]);
  });
});

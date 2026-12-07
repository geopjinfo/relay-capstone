import { describe, expect, it } from 'vitest';
import { latestNews, runStory, stepSentence } from '../../../src/narrator/run-story.js';
import { runOf, stepOf } from '../../support/fixtures.js';

const WF = 'wf_support_triage';

describe('run story (REQ-361)', () => {
  it('REQ-361: one sentence per step from its type, status and output, with status words from the copy', () => {
    const say = (s: Parameters<typeof stepOf>[0]) => stepSentence(stepOf(s));
    expect(
      say({ step_seq: 1, node_id: 'classify', type: 'ai', output: { category: 'refund_request' } }),
    ).toEqual({
      state: 'done',
      text: 'Succeeded in 12 ms: category refund_request.',
    });
    expect(
      say({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: true } }).text,
    ).toBe('Checked: yes, so it took the Yes branch.');
    expect(
      say({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: false } }).text,
    ).toBe('Checked: no, so it took the No branch.');
    expect(
      say({ step_seq: 3, node_id: 'refund_gate', type: 'approval', status: 'waiting' }),
    ).toEqual({
      state: 'active',
      text: 'Waiting for someone to approve or reject.',
    });
    expect(
      say({ step_seq: 3, node_id: 'refund_gate', type: 'approval', duration_ms: 2500 }).text,
    ).toBe('Approved in 2.5 s.');
    expect(
      say({ step_seq: 3, node_id: 'refund_gate', type: 'approval', status: 'cancelled' }),
    ).toEqual({
      state: 'failed',
      text: 'Rejected, so the run stopped here.',
    });
    expect(
      say({
        step_seq: 4,
        node_id: 'issue_refund',
        type: 'order_action',
        idempotency_key: 'run_1:4',
      }).text,
    ).toBe('Sent in 12 ms, and the service answered.');
    expect(
      say({
        step_seq: 4,
        node_id: 'issue_refund',
        type: 'order_action',
        idempotency_key: 'run_1:4',
        attempts: [{ kind: 'http_call', status: 200, replayed: true }],
      }).text,
    ).toBe(
      "Sent in 12 ms. The service had already acted on this step key, so it didn't act again.",
    );
    expect(
      say({ step_seq: 4, node_id: 'issue_refund', type: 'order_action', status: 'retry_wait' })
        .text,
    ).toBe('Retrying: the last try failed, so it waits and tries again.');
    expect(
      say({ step_seq: 4, node_id: 'issue_refund', type: 'order_action', status: 'dispatching' })
        .text,
    ).toBe('Sending: the call is on its way.');
    const failed = say({
      step_seq: 5,
      node_id: 'x',
      type: 'http',
      status: 'failed',
      error: { code: 'max_steps_exceeded', message: 'free text from the engine' },
    });
    expect(failed).toEqual({
      state: 'failed',
      text: 'Failed: The run reached its step cap and stopped.',
    });
  });

  it('REQ-361: steps in the order they ran, then the rest muted: not yet on a live run', () => {
    const run = runOf(WF, {
      status: 'waiting_approval',
      steps: [
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: true } }),
        stepOf({
          step_seq: 1,
          node_id: 'classify',
          type: 'ai',
          output: { category: 'refund_request' },
        }),
        stepOf({ step_seq: 3, node_id: 'refund_gate', type: 'approval', status: 'waiting' }),
      ],
    });
    const lines = runStory(run);
    expect(lines.map((l) => [l.node_id, l.state])).toEqual([
      ['classify', 'done'],
      ['route', 'done'],
      ['refund_gate', 'active'],
      ['issue_refund', 'ahead'],
      ['notify_customer', 'ahead'],
      ['notify_support', 'ahead'],
    ]);
    expect(lines[3]?.text).toMatch(/^Not yet\. /);
    expect(lines[3]?.step_seq).toBeNull();
  });

  it('REQ-361: once the run has ended, steps it never reached say they did not run', () => {
    const run = runOf(WF, {
      status: 'cancelled',
      steps: [
        stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: true } }),
        stepOf({ step_seq: 3, node_id: 'refund_gate', type: 'approval', status: 'cancelled' }),
      ],
    });
    const rest = runStory(run).filter((l) => l.step_seq === null);
    expect(rest.map((l) => [l.node_id, l.state, l.text])).toEqual([
      ['issue_refund', 'skipped', "Didn't run."],
      ['notify_customer', 'skipped', "Didn't run."],
      ['notify_support', 'skipped', "Didn't run."],
    ]);
  });

  it('REQ-361: the same run always tells the same story, and output text is made safe', () => {
    const run = runOf(WF, {
      steps: [stepOf({ step_seq: 1, node_id: 'classify', type: 'ai', output: { note: 'a‮b\nc' } })],
    });
    expect(runStory(run)).toEqual(runStory(structuredClone(run)));
    expect(runStory(run)[0]?.text).toBe('Succeeded in 12 ms: note a b c.');
  });

  it('REQ-361: the news is the latest step to run', () => {
    const run = runOf(WF, {
      steps: [
        stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: false } }),
      ],
    });
    expect(latestNews(runStory(run))?.node_id).toBe('route');
    expect(latestNews(runStory(runOf(WF)))).toBeUndefined();
  });
});

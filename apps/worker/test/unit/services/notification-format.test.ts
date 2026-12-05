import { describe, expect, it } from 'vitest';
import { notificationText, renderBody } from '../../../src/services/notification-format.js';

const event = (data: Record<string, unknown>, type = 'run.failed') => ({
  type,
  timestamp: '2026-12-05T00:00:00.000Z',
  data: {
    run_id: 'run_9',
    workflow_id: 'wf_pay',
    current_node_id: null,
    error_code: null,
    ...data,
  },
});

describe('notification text', () => {
  it('REQ-440: names the run, workflow, step and error for a failure, and the step for an approval wait', () => {
    expect(
      notificationText(
        event({ to_status: 'failed', current_node_id: 'charge', error_code: 'http_5xx' }),
      ),
    ).toBe('Run run_9 of workflow wf_pay failed at step charge (http_5xx).');
    expect(
      notificationText(event({ to_status: 'waiting_approval', current_node_id: 'gate' })),
    ).toBe('Run run_9 of workflow wf_pay is waiting for approval at step gate.');
    expect(notificationText(event({ to_status: 'succeeded' }, 'run.succeeded'))).toBe(
      'Run run_9 of workflow wf_pay is now succeeded.',
    );
    expect(notificationText({ type: 'notification.test', data: {} })).toBe(
      'Test notification from Relay: this channel is connected.',
    );
  });

  it('REQ-440: keeps chat markup and links out of ids taken from definitions and run data', () => {
    const text = notificationText(
      event({
        to_status: 'failed',
        workflow_id: '<!channel> [x](https://e.vil)',
        error_code: '*b*',
      }),
    );
    expect(text).toBe('Run run_9 of workflow __channel___x__https:__e_vil_ failed (_b_).');
    expect(
      notificationText(event({ to_status: 'failed', workflow_id: 'pay.evil-example.com' })),
    ).toBe('Run run_9 of workflow pay_evil-example_com failed.');
    expect(notificationText('not an object')).toBe(
      'Run unknown of workflow unknown is now unknown.',
    );
  });

  it('REQ-440: standard endpoints get the stored body unchanged', () => {
    const payload = event({ to_status: 'failed' });
    expect(renderBody('standard', payload)).toBe(JSON.stringify(payload));
    expect(JSON.parse(renderBody('slack', payload))).toEqual({
      text: 'Run run_9 of workflow wf_pay failed.',
    });
  });
});

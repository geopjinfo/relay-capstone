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

  it('REQ-598: a spend anomaly says what, which day, against what usual, and why, as plain text', () => {
    const anomaly = (data: Record<string, unknown>) => ({
      type: 'ai.spend_anomaly',
      timestamp: '2026-12-08T00:10:00.000Z',
      data: {
        subject_kind: 'workflow',
        subject: 'wf_pay',
        day: '2026-12-07',
        metric: 'daily_spend',
        value_micros: '60004999',
        median_micros: '20000000',
        driver: 'more_runs',
        ...data,
      },
    });
    expect(notificationText(anomaly({}))).toBe(
      'AI spend anomaly: AI spend of workflow wf_pay on 2026-12-07 was $60.00 against a usual $20.00, mostly from more runs than usual.',
    );
    expect(
      notificationText(
        anomaly({
          subject_kind: 'model',
          subject: 'openai/gpt-6-luna',
          metric: 'cost_per_run',
          driver: 'pricier_model',
          value_micros: '5000',
        }),
      ),
    ).toBe(
      'AI spend anomaly: AI cost per run of model openai_gpt-6-luna on 2026-12-07 was $0.01 against a usual $20.00, mostly from a pricier model.',
    );
    // Markup, a bad day or amount and an unknown driver never reach the channel as given.
    expect(
      notificationText(
        anomaly({ subject: '<!channel>', day: '<b>', value_micros: '1e9', driver: 'unclear' }),
      ),
    ).toBe(
      'AI spend anomaly: AI spend of workflow __channel_ on an unknown day was an unknown amount against a usual $20.00.',
    );
    expect(JSON.parse(renderBody('slack', anomaly({})))).toEqual({
      text: 'AI spend anomaly: AI spend of workflow wf_pay on 2026-12-07 was $60.00 against a usual $20.00, mostly from more runs than usual.',
    });
  });

  it('REQ-376: a drift flag names the step, workflow and day with its share against the 7 days before', () => {
    const drift = (data: Record<string, unknown>) => ({
      type: 'ai.health_drift',
      timestamp: '2026-12-08T01:00:00.000Z',
      data: {
        workspace_id: 'ws_default',
        event_id: '0-1',
        drift_id: 'drift_1',
        workflow_id: 'wf_support_triage',
        node_id: 'classify',
        day: '2026-12-07',
        rate: 0.3,
        baseline_rate: 0.1,
        steps: 20,
        baseline_steps: 50,
        ...data,
      },
    });
    const line =
      'AI step drift: step classify of workflow wf_support_triage on 2026-12-07 had 30% of its 20 ended steps repaired or failing the schema, against 10% of 50 over the 7 days before.';
    expect(notificationText(drift({}))).toBe(line);
    expect(notificationText(drift({ rate: 0.125, baseline_rate: 0.004 }))).toBe(
      line.replace('30%', '13%').replace('10%', 'under 1%'),
    );
    // Markup in ids, a bad day and numbers outside their range never reach the channel as given.
    expect(
      notificationText(
        drift({
          node_id: '<!channel>',
          workflow_id: 'pay.evil-example.com',
          day: '<b>',
          rate: 2,
          baseline_rate: '0.1',
          steps: 1.5,
          baseline_steps: -1,
        }),
      ),
    ).toBe(
      'AI step drift: step __channel_ of workflow pay_evil-example_com on an unknown day had an unknown share of its ended steps repaired or failing the schema, against an unknown share over the 7 days before.',
    );
    expect(notificationText(drift({ rate: 1, baseline_rate: 0 }))).toBe(
      line.replace('30%', '100%').replace('10%', '0%'),
    );
    expect(
      notificationText(
        drift({
          node_id: undefined,
          workflow_id: undefined,
          rate: Number.NaN,
          baseline_rate: Infinity,
          steps: 0,
          baseline_steps: Number.MAX_SAFE_INTEGER + 2,
        }),
      ),
    ).toBe(
      'AI step drift: step unknown of workflow unknown on 2026-12-07 had an unknown share of its ended steps repaired or failing the schema, against an unknown share over the 7 days before.',
    );
    expect(JSON.parse(renderBody('slack', drift({})))).toEqual({ text: line });
    expect(renderBody('email', drift({}))).toBe(line);
    expect(renderBody('teams', drift({}))).toContain(JSON.stringify(line));
    expect(renderBody('teams_bot', drift({}))).toContain(JSON.stringify(line));
  });

  it('REQ-376: an enum drift flag names the step, field, value and both shares as plain text', () => {
    const drift = (data: Record<string, unknown>) => ({
      type: 'ai.enum_drift',
      timestamp: '2026-12-08T01:00:00.000Z',
      data: {
        workspace_id: 'ws_default',
        event_id: '0-30000000000000000001',
        drift_id: 'aed_1',
        workflow_id: 'wf_support_triage',
        node_id: 'route',
        day: '2026-12-07',
        field: 'queue',
        value: '"refund"',
        share: 0.4,
        baseline_share: 0.02,
        count: 16,
        total: 40,
        baseline_count: 2,
        baseline_total: 100,
        ...data,
      },
    });
    const line =
      'AI enum drift: step route of workflow wf_support_triage answered queue = refund in 40% of 40 declared answers on 2026-12-07, against 2% of 100 over the 7 days before.';
    expect(notificationText(drift({}))).toBe(line);
    expect(notificationText(drift({ value: '3', baseline_share: 0.001 }))).toBe(
      line.replace('= refund', '= 3').replace('against 2%', 'against under 1%'),
    );
    // Markup in ids or the value, bad JSON and numbers out of range never reach the channel.
    expect(
      notificationText(
        drift({
          node_id: '<!channel>',
          field: '[x](https://e.vil)',
          value: '"<@U1> pay.evil-example.com"',
          day: 'soon',
          share: 7,
          total: 0,
          baseline_total: 1.5,
        }),
      ),
    ).toBe(
      'AI enum drift: step __channel_ of workflow wf_support_triage answered _x__https:__e_vil_ = __U1__pay_evil-example_com in an unknown share of its declared answers on an unknown day, against 2% over the 7 days before.',
    );
    expect(notificationText(drift({ value: '{not json' }))).toContain('= unknown in');
    expect(notificationText(drift({ value: '{"a":1}' }))).toContain('= unknown in');
    expect(JSON.parse(renderBody('slack', drift({})))).toEqual({ text: line });
    expect(renderBody('teams', drift({}))).toContain(JSON.stringify(line));
  });

  it('REQ-599: a weekly digest says the week, its spend, the change and how many suggestions wait', () => {
    const digest = (data: Record<string, unknown>) => ({
      type: 'ai.spend_digest',
      timestamp: '2026-12-07T00:01:00.000Z',
      data: {
        from: '2026-11-30',
        to: '2026-12-06',
        week_micros: '12345678',
        prior_week_micros: '10000000',
        change_pct: 23,
        suggestions: [{ kind: 'review_anomalies' }, { kind: 'cap_repair_calls' }],
        ...data,
      },
    });
    expect(notificationText(digest({}))).toBe(
      'AI spend for 2026-11-30 to 2026-12-06: $12.35 (+23% on the week before). 2 suggestions to review.',
    );
    expect(notificationText(digest({ change_pct: -40, suggestions: [{}] }))).toBe(
      'AI spend for 2026-11-30 to 2026-12-06: $12.35 (-40% on the week before). 1 suggestion to review.',
    );
    expect(notificationText(digest({ change_pct: null, suggestions: [] }))).toBe(
      'AI spend for 2026-11-30 to 2026-12-06: $12.35. No suggestions.',
    );
    // Nothing from the body but days and digits reaches the channel.
    expect(
      notificationText(
        digest({ from: '<!channel>', week_micros: 'evil.example.com', change_pct: '5 <b>' }),
      ),
    ).toBe(
      'AI spend for an unknown day to 2026-12-06: an unknown amount. 2 suggestions to review.',
    );
    expect(JSON.parse(renderBody('slack', digest({ suggestions: [] })))).toEqual({
      text: 'AI spend for 2026-11-30 to 2026-12-06: $12.35 (+23% on the week before). No suggestions.',
    });
  });

  it('REQ-440: standard endpoints get the stored body unchanged', () => {
    const payload = event({ to_status: 'failed' });
    expect(renderBody('standard', payload)).toBe(JSON.stringify(payload));
    expect(JSON.parse(renderBody('slack', payload))).toEqual({
      text: 'Run run_9 of workflow wf_pay failed.',
    });
  });

  it('REQ-461: with Slack approvals on, a pending approval comes with a reason box and Approve and Reject buttons', () => {
    const payload = event(
      { to_status: 'waiting_approval', current_node_id: 'gate' },
      'run.waiting_approval',
    );
    const body: unknown = JSON.parse(renderBody('slack', payload, { slackApprovals: true }));
    const text = 'Run run_9 of workflow wf_pay is waiting for approval at step gate.';
    const value = JSON.stringify({ r: 'run_9', n: 'gate' });
    expect(body).toEqual({
      text,
      blocks: [
        { type: 'section', text: { type: 'plain_text', text } },
        {
          type: 'input',
          optional: true,
          label: { type: 'plain_text', text: 'Reason (needed to reject)' },
          element: {
            type: 'plain_text_input',
            action_id: 'relay_reason',
            multiline: true,
            max_length: 1000,
          },
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              action_id: 'relay_approve',
              style: 'primary',
              text: { type: 'plain_text', text: 'Approve' },
              value,
            },
            {
              type: 'button',
              action_id: 'relay_reject',
              style: 'danger',
              text: { type: 'plain_text', text: 'Reject' },
              value,
            },
          ],
        },
      ],
    });
  });

  it('REQ-461: plain text when the flag is off, for other events, unusable ids and the test message', () => {
    const W = 'run.waiting_approval';
    const waiting = event({ to_status: 'waiting_approval', current_node_id: 'gate' }, W);
    const plain = (payload: unknown, on = true): string[] => {
      const body: unknown = JSON.parse(renderBody('slack', payload, { slackApprovals: on }));
      return typeof body === 'object' && body !== null ? Object.keys(body) : [];
    };
    expect(plain(waiting)).toEqual(['text', 'blocks']);
    expect(plain(waiting, false)).toEqual(['text']);
    // Another event type gets no buttons, even if it carries the waiting status.
    expect(plain(event({ to_status: 'waiting_approval', current_node_id: 'gate' }))).toEqual([
      'text',
    ]);
    expect(plain(event({ to_status: 'failed', current_node_id: 'gate' }, W))).toEqual(['text']);
    expect(plain(event({ to_status: 'waiting_approval', current_node_id: null }, W))).toEqual([
      'text',
    ]);
    expect(
      plain(event({ to_status: 'waiting_approval', current_node_id: 'gate', run_id: 'bad id' }, W)),
    ).toEqual(['text']);
    expect(
      plain(event({ to_status: 'waiting_approval', current_node_id: 'x'.repeat(201) }, W)),
    ).toEqual(['text']);
    expect(plain({ type: 'notification.test', data: { to_status: 'waiting_approval' } })).toEqual([
      'text',
    ]);
    // Teams and standard bodies never change with the Slack flag.
    expect(renderBody('standard', waiting, { slackApprovals: true })).toBe(JSON.stringify(waiting));
  });

  it("REQ-462: the Teams bot's pending approval is a card with a reason box, Approve and Reject executes and a refresh", () => {
    const payload = event(
      { to_status: 'waiting_approval', current_node_id: 'gate' },
      'run.waiting_approval',
    );
    const text = 'Run run_9 of workflow wf_pay is waiting for approval at step gate.';
    const data = { r: 'run_9', n: 'gate', t: text };
    const body: unknown = JSON.parse(renderBody('teams_bot', payload));
    expect(body).toEqual({
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body: [
              { type: 'TextBlock', text, wrap: true },
              {
                type: 'Input.Text',
                id: 'reason',
                label: 'Reason (needed to reject)',
                isMultiline: true,
                maxLength: 1000,
              },
            ],
            refresh: { action: { type: 'Action.Execute', verb: 'relay.refresh', data } },
            actions: [
              {
                type: 'Action.Execute',
                title: 'Approve',
                verb: 'relay.approve',
                style: 'positive',
                data,
              },
              {
                type: 'Action.Execute',
                title: 'Reject',
                verb: 'relay.reject',
                style: 'destructive',
                data,
              },
            ],
          },
        },
      ],
    });
  });

  it('REQ-462: every other event goes to the Teams bot as a one-line card without buttons', () => {
    const card = (payload: unknown): unknown => JSON.parse(renderBody('teams_bot', payload));
    const line = (text: string) => ({
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body: [{ type: 'TextBlock', text, wrap: true }],
          },
        },
      ],
    });
    expect(card(event({ to_status: 'failed', error_code: 'boom' }))).toEqual(
      line('Run run_9 of workflow wf_pay failed (boom).'),
    );
    // The waiting status on another event type, or no usable gate, gets no buttons either.
    expect(card(event({ to_status: 'waiting_approval', current_node_id: 'gate' }))).toEqual(
      line('Run run_9 of workflow wf_pay is waiting for approval at step gate.'),
    );
    expect(
      card(event({ to_status: 'waiting_approval', current_node_id: null }, 'run.waiting_approval')),
    ).toEqual(line('Run run_9 of workflow wf_pay is waiting for approval.'));
  });

  it('REQ-488: a reminder or escalation repeat says why it came, and keeps the Slack buttons', () => {
    const waiting = (notice: unknown) =>
      event(
        { to_status: 'waiting_approval', current_node_id: 'gate', notice },
        'run.waiting_approval',
      );
    expect(notificationText(waiting({ kind: 'reminder', number: 3 }))).toBe(
      'Reminder 3: Run run_9 of workflow wf_pay is waiting for approval at step gate.',
    );
    expect(notificationText(waiting({ kind: 'escalated' }))).toBe(
      'Escalated: Run run_9 of workflow wf_pay is waiting for approval at step gate. ' +
        'Backup approvers can now decide it.',
    );
    // Anything else in the field is ignored rather than echoed.
    for (const odd of [{ kind: 'reminder', number: '<!here>' }, { kind: 'nag' }, 'x'])
      expect(notificationText(waiting(odd))).toBe(
        'Run run_9 of workflow wf_pay is waiting for approval at step gate.',
      );
    const slack: unknown = JSON.parse(
      renderBody('slack', waiting({ kind: 'reminder', number: 1 }), { slackApprovals: true }),
    );
    expect(JSON.stringify(slack)).toContain('relay_approve');
    expect(slack).toMatchObject({
      text: 'Reminder 1: Run run_9 of workflow wf_pay is waiting for approval at step gate.',
    });
  });
});

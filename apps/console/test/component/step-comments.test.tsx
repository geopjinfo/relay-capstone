// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const STEP = 'notify_customer';
const AT = '2026-12-08T10:00:00.000Z';
const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});

const comment = (over: Record<string, unknown> = {}) => ({
  id: 'cmt_000000000000000000000001',
  node_id: STEP,
  body: 'Should this wait for the refund?',
  author: 'ana@example.com',
  yours: false,
  mentions: ['george@example.com'],
  mentions_you: true,
  created_at: AT,
  ...over,
});
const thread = (over: Record<string, unknown> = {}) => ({
  ...comment(),
  resolved_at: null,
  resolved_by: null,
  replies: [],
  ...over,
});

async function openStep(options: { on?: boolean; routes?: Record<string, Responder> } = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [flag('RELAY_STEP_COMMENTS', options.on ?? true)],
        }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`GET /workflows/${WF}/comments?node_id=${STEP}`]: () => json(200, { threads: [thread()] }),
      ...options.routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const pane = screen.getByRole('region', { name: 'Steps' });
  const row = [...pane.querySelectorAll<HTMLElement>('[data-step-row]')].find((b) =>
    within(b).queryByText(STEP, { selector: 'code' }),
  );
  const user = userEvent.setup();
  if (row !== undefined) await user.click(row);
  await screen.findByRole('heading', { name: `Step ${STEP}` });
  return { ...view, user };
}

const posts = (calls: Recorded[], tail: string) =>
  calls.filter((c) => c.method === 'POST' && c.path.endsWith(tail));

describe('review comments on steps (REQ-331)', () => {
  it('REQ-331: shows the selected step’s open threads with author, mention and replies', async () => {
    await openStep({
      routes: {
        [`GET /workflows/${WF}/comments?node_id=${STEP}`]: () =>
          json(200, {
            threads: [
              thread({
                replies: [
                  comment({
                    id: 'cmt_000000000000000000000002',
                    body: 'Yes, after the gate.',
                    author: 'george@example.com',
                    yours: true,
                    mentions: [],
                    mentions_you: false,
                  }),
                ],
              }),
            ],
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    const open = within(section).getByRole('list', { name: 'Open threads' });
    expect(within(open).getByText('Should this wait for the refund?')).toBeInTheDocument();
    expect(within(open).getByText('ana@example.com')).toBeInTheDocument();
    expect(within(open).getByText('Mentions you')).toBeInTheDocument();
    const replies = within(open).getByRole('list', { name: 'Replies to ana@example.com' });
    expect(within(replies).getByText('george@example.com (you)')).toBeInTheDocument();
    expect(within(replies).getByText('Yes, after the gate.')).toBeInTheDocument();
  });

  it('REQ-331: posts a new comment on the step and shows the answer without reloading', async () => {
    const { user, calls } = await openStep({
      routes: {
        [`GET /workflows/${WF}/comments?node_id=${STEP}`]: () => json(200, { threads: [] }),
        [`POST /workflows/${WF}/comments`]: () =>
          json(
            201,
            thread({
              id: 'cmt_000000000000000000000009',
              body: 'Ping @ana@example.com',
              author: 'george@example.com',
              yours: true,
              mentions: ['ana@example.com'],
              mentions_you: false,
            }),
          ),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    expect(await within(section).findByText('No open comments on this step.')).toBeInTheDocument();
    await user.type(
      within(section).getByRole('textbox', { name: `New comment on ${STEP}` }),
      'Ping @ana@example.com',
    );
    await user.click(within(section).getByRole('button', { name: 'Comment' }));
    expect(await within(section).findByText('Ping @ana@example.com')).toBeInTheDocument();
    expect(within(section).getByText('Comment added.')).toBeInTheDocument();
    expect(within(section).getByRole('textbox', { name: `New comment on ${STEP}` })).toHaveValue(
      '',
    );
    const sent = posts(calls, '/comments');
    expect(sent).toHaveLength(1);
    // The answer is the thread: the list is not read again.
    expect(
      calls.filter((c) => c.method === 'GET' && c.path.startsWith(`/workflows/${WF}/comments`)),
    ).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? '{}')).toEqual({
      node_id: STEP,
      body: 'Ping @ana@example.com',
    });
  });

  it('REQ-331: replies to a thread with its id', async () => {
    const { user, calls } = await openStep({
      routes: {
        [`POST /workflows/${WF}/comments`]: () =>
          json(
            201,
            thread({
              replies: [
                comment({
                  id: 'cmt_000000000000000000000003',
                  body: 'Done',
                  author: 'george@example.com',
                }),
              ],
            }),
          ),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    await user.click(await within(section).findByRole('button', { name: 'Reply' }));
    await user.type(
      within(section).getByRole('textbox', { name: 'Reply to ana@example.com' }),
      'Done',
    );
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(await within(section).findByText('Reply added.')).toBeInTheDocument();
    expect(JSON.parse(posts(calls, '/comments')[0]?.body ?? '{}')).toEqual({
      node_id: STEP,
      body: 'Done',
      thread_id: 'cmt_000000000000000000000001',
    });
    expect(
      within(section).queryByRole('textbox', { name: 'Reply to ana@example.com' }),
    ).not.toBeInTheDocument();
  });

  it('REQ-331: resolving folds the thread under Resolved threads, and Reopen brings it back', async () => {
    const id = 'cmt_000000000000000000000001';
    const { user, calls } = await openStep({
      routes: {
        [`POST /workflows/${WF}/comments/${id}/resolve`]: () =>
          json(200, thread({ resolved_at: AT, resolved_by: 'george@example.com' })),
        [`POST /workflows/${WF}/comments/${id}/reopen`]: () => json(200, thread()),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    await user.click(await within(section).findByRole('button', { name: 'Resolve thread' }));
    expect(await within(section).findByText('Thread resolved.')).toBeInTheDocument();
    expect(within(section).queryByRole('list', { name: 'Open threads' })).not.toBeInTheDocument();
    await user.click(within(section).getByText('Resolved threads (1)'));
    const resolved = within(section).getByRole('list', { name: 'Resolved threads' });
    expect(within(resolved).getByText(/Resolved by george@example\.com/)).toBeInTheDocument();
    await user.click(within(resolved).getByRole('button', { name: 'Reopen thread' }));
    await waitFor(() => {
      expect(within(section).getByRole('list', { name: 'Open threads' })).toBeInTheDocument();
    });
    expect(posts(calls, '/resolve')).toHaveLength(1);
    expect(posts(calls, '/reopen')).toHaveLength(1);
  });

  it('REQ-331: a refused comment keeps the text and says why', async () => {
    const { user } = await openStep({
      routes: {
        [`POST /workflows/${WF}/comments`]: () =>
          json(409, {
            error: { code: 'comment_limit_reached', message: 'Workflow already has 1000 comments' },
          }),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    const box = await within(section).findByRole('textbox', { name: `New comment on ${STEP}` });
    await user.type(box, 'One more');
    await user.click(within(section).getByRole('button', { name: 'Comment' }));
    expect(await within(section).findByText(/^Not saved: /)).toBeInTheDocument();
    expect(box).toHaveValue('One more');
  });

  it('REQ-331: lists threads oldest first and keeps that order when a newer one is added', async () => {
    const older = thread({ id: 'cmt_000000000000000000000001', body: 'First', created_at: AT });
    const newer = thread({
      id: 'cmt_000000000000000000000002',
      body: 'Second',
      created_at: '2026-12-08T11:00:00.000Z',
    });
    const { user } = await openStep({
      routes: {
        [`GET /workflows/${WF}/comments?node_id=${STEP}`]: () =>
          json(200, { threads: [older, newer] }),
        [`POST /workflows/${WF}/comments`]: () =>
          json(
            201,
            thread({
              id: 'cmt_000000000000000000000003',
              body: 'Third',
              created_at: '2026-12-08T12:00:00.000Z',
            }),
          ),
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    const bodies = () =>
      within(within(section).getByRole('list', { name: 'Open threads' }))
        .getAllByText(/^(First|Second|Third)$/)
        .map((e) => e.textContent);
    await within(section).findByText('Second');
    expect(bodies()).toEqual(['First', 'Second']);
    await user.type(
      within(section).getByRole('textbox', { name: `New comment on ${STEP}` }),
      'Third',
    );
    await user.click(within(section).getByRole('button', { name: 'Comment' }));
    await within(section).findByText('Third');
    expect(bodies()).toEqual(['First', 'Second', 'Third']);
  });

  it('REQ-331: a list that fails to load says so and Try again reads it again', async () => {
    let reads = 0;
    const { user } = await openStep({
      routes: {
        [`GET /workflows/${WF}/comments?node_id=${STEP}`]: () => {
          reads += 1;
          return reads === 1
            ? json(500, { error: { code: 'internal', message: 'Database unavailable' } })
            : json(200, { threads: [thread()] });
        },
      },
    });
    const section = await screen.findByRole('region', { name: 'Comments' });
    await user.click(await within(section).findByRole('button', { name: 'Try again' }));
    expect(
      await within(section).findByText('Should this wait for the refund?'),
    ).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it('REQ-331: switching steps starts an empty comment box for the new step', async () => {
    const { user } = await openStep();
    const section = await screen.findByRole('region', { name: 'Comments' });
    await user.type(
      await within(section).findByRole('textbox', { name: `New comment on ${STEP}` }),
      'half typed',
    );
    const pane = screen.getByRole('region', { name: 'Steps' });
    const other = [...pane.querySelectorAll<HTMLElement>('[data-step-row]')].find((b) =>
      within(b).queryByText('refund_gate', { selector: 'code' }),
    );
    if (other !== undefined) await user.click(other);
    await screen.findByRole('heading', { name: 'Step refund_gate' });
    expect(
      screen.queryByRole('textbox', { name: `New comment on ${STEP}` }),
    ).not.toBeInTheDocument();
  });

  it('REQ-331: with the flag off the step panel has no comments and asks for none', async () => {
    const { calls } = await openStep({ on: false });
    expect(screen.queryByRole('region', { name: 'Comments' })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path.includes('/comments'))).toEqual([]);
  });

  it('REQ-331: the comments section has no axe violations', async () => {
    const { container } = await openStep();
    await screen.findByText('Should this wait for the refund?');
    expect(await axeViolations(container)).toEqual([]);
  });
});

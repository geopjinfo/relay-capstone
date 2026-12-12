import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { UnitOfWork } from '@relay/db';
import type { AccessResolver } from '../../../src/lib/permissions.js';
import type { ApprovalService } from '../../../src/services/approval-service.js';
import { fail } from '../../../src/services/result.js';
import {
  createSlackInteractionService,
  type SlackClick,
  type SlackInteractionRepositories,
} from '../../../src/services/slack-interaction-service.js';
import type { SlackLinkService } from '../../../src/services/slack-link-service.js';

// REQ-461 part two: the press paths that are awkward to reach through the real api.
const log = pino({ level: 'silent' });
const trail = { requestId: 'req_1', traceId: null };
const click: SlackClick = {
  teamId: 'T0TEAM',
  teamDomain: 'acme',
  userId: 'U0ANA',
  userName: 'ana',
  action: 'approve',
  runId: 'run_1',
  nodeId: 'gate',
};

function service(opts: {
  readonly linkedTo?: string | null;
  readonly pending?: () => string | null;
  readonly decide?: ApprovalService['decide'];
  readonly offer?: SlackLinkService['offer'];
  readonly mustEnrolTotp?: boolean;
}) {
  let decided = 0;
  const uow: UnitOfWork<SlackInteractionRepositories> = {
    transaction: (fn) =>
      fn({
        slackLinks: {
          userFor: () => Promise.resolve(opts.linkedTo === undefined ? 'usr_1' : opts.linkedTo),
        },
        approvals: {
          pendingAt: () => Promise.resolve(opts.pending === undefined ? 'apr_1' : opts.pending()),
          listForRun: () => Promise.resolve([]),
        },
      }),
  };
  const access: AccessResolver = {
    workspaceId: 'ws_1',
    accessOf: () => Promise.resolve({ role: 'admin', grants: new Map(), caps: new Map() }),
    workflowOf: () => Promise.resolve('wf_1'),
  };
  const svc = createSlackInteractionService({
    uow,
    links: {
      offer: opts.offer ?? (() => Promise.reject(new Error('unused'))),
    },
    approvals: {
      decide: (...args) => {
        decided += 1;
        return (opts.decide ?? (() => Promise.reject(new Error('unused'))))(...args);
      },
    },
    access,
    publicUrl: 'https://relay.example.com',
    ...(opts.mustEnrolTotp === undefined
      ? {}
      : { mustEnrolTotp: () => Promise.resolve(opts.mustEnrolTotp === true) }),
  });
  return { svc, decided: () => decided };
}

describe('slack interaction service', () => {
  it('REQ-461: an admin who still has to enrol TOTP is refused and nothing is decided', async () => {
    const s = service({ mustEnrolTotp: true });
    expect(await s.svc.press(click, log, trail)).toEqual({
      kind: 'private',
      text: 'Set up two-factor sign-in in Relay before deciding approvals.',
    });
    expect(s.decided()).toBe(0);
  });

  it('REQ-461: a second vote on a gate that still waits keeps the message and its buttons', async () => {
    const s = service({
      decide: () => Promise.resolve(fail('approval_already_decided', 'You have already approved')),
    });
    expect(await s.svc.press(click, log, trail)).toEqual({
      kind: 'private',
      text: 'You have already voted on this approval; it still needs more votes.',
    });
  });

  it('REQ-461: a gate decided between the read and the press replaces the message', async () => {
    const answers = ['apr_1', null];
    const s = service({
      pending: () => (answers.length === 0 ? null : (answers.shift() ?? null)),
      decide: () => Promise.resolve(fail('approval_already_decided', 'Already decided')),
    });
    expect(await s.svc.press(click, log, trail)).toEqual({
      kind: 'final',
      text: 'Approval for run run_1 of workflow wf_1 at step gate: already decided.',
    });
  });

  it("REQ-461: the decision's audit source carries the interaction request's id and trace id", async () => {
    let source: unknown;
    const s = service({
      decide: (_id, _decision, _by, _log, src) => {
        source = src;
        return Promise.resolve(fail('approval_already_decided', 'Already decided'));
      },
    });
    await s.svc.press(click, log, { requestId: 'req_9', traceId: 'a'.repeat(32) });
    expect(source).toEqual({
      actorType: 'user',
      actorId: 'usr_1',
      channel: 'api',
      requestId: 'req_9',
      traceId: 'a'.repeat(32),
    });
  });

  it('REQ-461: a link offer that fails still answers Slack, privately', async () => {
    const s = service({
      linkedTo: null,
      offer: () => Promise.resolve(fail('database_unavailable', 'down')),
    });
    const reply = await s.svc.press(click, log, trail);
    expect(reply.kind).toBe('private');
    expect(reply.text).toContain('could not make a link');
  });
});

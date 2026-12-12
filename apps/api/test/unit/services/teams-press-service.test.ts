import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GrantRole } from '@relay/contract';
import type { Approval, UnitOfWork } from '@relay/db';
import type { AccessResolver } from '../../../src/lib/permissions.js';
import type { ApprovalService } from '../../../src/services/approval-service.js';
import { fail } from '../../../src/services/result.js';
import {
  createTeamsPressService,
  type TeamsPress,
  type TeamsPressRepositories,
} from '../../../src/services/teams-press-service.js';
import type { TeamsLinkService } from '../../../src/services/teams-link-service.js';

// REQ-462 part three: the press paths that are awkward to reach through the real api.
const log = pino({ level: 'silent' });
const trail = { requestId: 'req_1', traceId: null };
const press: TeamsPress = {
  tenantId: '11111111-2222-3333-4444-555555555555',
  aadObjectId: 'aaaaaaaa-0000-4000-8000-00000000000a',
  userName: 'Ana',
  verb: 'approve',
  runId: 'run_1',
  nodeId: 'gate',
  text: 'Waiting.',
};

const Card = z.looseObject({
  body: z.array(z.looseObject({ text: z.string().optional() })),
  actions: z.array(z.looseObject({ verb: z.string().optional() })).optional(),
});
const note = (c: unknown) => Card.parse(c).body[1]?.text;
const verbs = (c: unknown) =>
  (Card.parse(c).actions ?? []).flatMap((a) => (a.verb === undefined ? [] : [a.verb]));

const ended = (status: Approval['status']): Approval => ({
  id: 'apr_1',
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 2,
  message: 'ok?',
  status,
  decidedBy: 'usr_9',
  decidedAt: new Date(),
  createdAt: new Date(),
  decidedVia: 'session',
  decidedByUserId: 'usr_9',
  decidedRole: 'approver',
  comment: null,
});

function service(opts: {
  readonly linkedTo?: string | null;
  readonly pending?: () => string | null;
  readonly history?: readonly Approval[];
  readonly decide?: ApprovalService['decide'];
  readonly offer?: TeamsLinkService['offer'];
  readonly mustEnrolTotp?: boolean;
  readonly role?: 'viewer' | 'approver' | 'admin';
  readonly grants?: ReadonlyMap<string, GrantRole>;
  readonly workflow?: string;
}) {
  let decided = 0;
  let offered = 0;
  const uow: UnitOfWork<TeamsPressRepositories> = {
    transaction: (fn) =>
      fn({
        teamsLinks: {
          userFor: () => Promise.resolve(opts.linkedTo === undefined ? 'usr_1' : opts.linkedTo),
        },
        approvals: {
          pendingAt: () => Promise.resolve(opts.pending === undefined ? 'apr_1' : opts.pending()),
          listForRun: () => Promise.resolve(opts.history ?? []),
        },
      }),
  };
  const access: AccessResolver = {
    workspaceId: 'ws_1',
    accessOf: () =>
      Promise.resolve({
        role: opts.role ?? 'admin',
        grants: opts.grants ?? new Map(),
        caps: new Map(),
      }),
    workflowOf: () => Promise.resolve(opts.workflow ?? 'wf_1'),
  };
  const svc = createTeamsPressService({
    uow,
    links: {
      offer: (...args) => {
        offered += 1;
        return (opts.offer ?? (() => Promise.reject(new Error('unused'))))(...args);
      },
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
  return { svc, decided: () => decided, offered: () => offered };
}

describe('teams press service', () => {
  it('REQ-462: an admin who still has to enrol TOTP is refused and nothing is decided', async () => {
    const s = service({ mustEnrolTotp: true });
    const c = await s.svc.press(press, log, trail);
    expect(note(c)).toBe('Set up two-factor sign-in in Relay before deciding approvals.');
    expect(verbs(c)).toEqual(['relay.approve', 'relay.reject']);
    expect(s.decided()).toBe(0);
  });

  it("REQ-462: approvals:decide is judged on the run's own workflow, so a grant elsewhere does not count", async () => {
    const grants = new Map<string, GrantRole>([['wf_mine', 'approver']]);
    const elsewhere = service({ role: 'viewer', grants, workflow: 'wf_other' });
    expect(note(await elsewhere.svc.press(press, log, trail))).toBe(
      'Your Relay role does not allow deciding approvals for this workflow.',
    );
    expect(elsewhere.decided()).toBe(0);
    const here = service({
      role: 'viewer',
      grants,
      workflow: 'wf_mine',
      decide: () => Promise.resolve(fail('approval_already_decided', 'Already decided')),
    });
    await here.svc.press(press, log, trail);
    expect(here.decided()).toBe(1);
  });

  it('REQ-462: an ended gate shows where it ended to anyone, before any link is offered', async () => {
    const s = service({
      linkedTo: null,
      pending: () => null,
      history: [ended('rejected')],
    });
    const c = await s.svc.press(press, log, trail);
    expect(verbs(c)).toEqual([]);
    expect(note(c)).toBe(
      'Approval for run run_1 of workflow wf_1 at step gate: rejected in Relay.',
    );
    expect(s.offered()).toBe(0);
  });

  it('REQ-462: a link offer that fails still answers with the card and a note', async () => {
    const s = service({
      linkedTo: null,
      offer: () => Promise.resolve(fail('database_unavailable', 'down')),
    });
    expect(note(await s.svc.press(press, log, trail))).toContain('could not make a link');
  });

  it('REQ-462: a gate decided between the read and the press shows it is already decided', async () => {
    const answers = ['apr_1', null];
    const s = service({
      pending: () => (answers.length === 0 ? null : (answers.shift() ?? null)),
      decide: () => Promise.resolve(fail('approval_already_decided', 'Already decided')),
    });
    const c = await s.svc.press(press, log, trail);
    expect(verbs(c)).toEqual([]);
    expect(note(c)).toBe('Approval for run run_1 of workflow wf_1 at step gate: already decided.');
  });

  it('REQ-462: a long reason is cut at 1,000 characters without splitting an emoji', async () => {
    let comment: string | undefined;
    const s = service({
      decide: (_id, _d, decider) => {
        comment = decider.comment;
        return Promise.resolve(fail('approval_already_decided', 'x'));
      },
    });
    await s.svc.press({ ...press, verb: 'reject', reason: `${'a'.repeat(999)}😀😀` }, log, trail);
    expect(Array.from(comment ?? '')).toHaveLength(1_000);
    expect(comment?.endsWith('😀')).toBe(true);
  });
});

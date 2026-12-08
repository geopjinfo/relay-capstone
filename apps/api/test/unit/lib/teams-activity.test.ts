import { describe, expect, it } from 'vitest';
import { readTeamsActivity, TeamsActivityBody } from '../../../src/lib/teams-activity.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const BOT = '28:bot-app-id';

function activity(over: Record<string, unknown> = {}): TeamsActivityBody {
  return TeamsActivityBody.parse({
    type: 'conversationUpdate',
    channelId: 'msteams',
    serviceUrl: 'https://smba.trafficmanager.net/emea/',
    from: { id: '29:ana', name: 'Ana Lima' },
    recipient: { id: BOT, name: 'Relay' },
    conversation: { id: '19:general@thread.tacv2', conversationType: 'channel', tenantId: TENANT },
    channelData: {
      tenant: { id: TENANT },
      team: { id: '19:team@thread.tacv2', name: 'Finance' },
      channel: { id: '19:general@thread.tacv2', name: 'General' },
    },
    membersAdded: [{ id: BOT }],
    ...over,
  });
}

describe('Teams activities (REQ-462)', () => {
  it('REQ-462: the bot added to a team channel is an install named team / channel', () => {
    expect(readTeamsActivity(activity(), TENANT)).toEqual({
      ok: true,
      event: {
        kind: 'installed',
        tenantId: TENANT,
        conversationId: '19:general@thread.tacv2',
        conversationType: 'channel',
        serviceUrl: 'https://smba.trafficmanager.net/emea/',
        name: 'Finance / General',
      },
    });
  });

  it('REQ-462: installationUpdate add and remove, personal and group chat names', () => {
    const personal = activity({
      type: 'installationUpdate',
      action: 'add',
      membersAdded: undefined,
      conversation: { id: 'a:personal', conversationType: 'personal' },
    });
    expect(readTeamsActivity(personal, TENANT)).toMatchObject({
      ok: true,
      event: { kind: 'installed', conversationType: 'personal', name: 'Ana Lima' },
    });
    const group = activity({
      conversation: { id: '19:group@thread.v2', conversationType: 'groupChat' },
    });
    expect(readTeamsActivity(group, TENANT)).toMatchObject({
      ok: true,
      event: { kind: 'installed', name: 'Group chat' },
    });
    expect(
      readTeamsActivity(activity({ type: 'installationUpdate', action: 'remove' }), TENANT),
    ).toEqual({
      ok: true,
      event: { kind: 'removed', tenantId: TENANT, conversationId: '19:general@thread.tacv2' },
    });
  });

  it('REQ-462: the bot removed, or the team deleted, is a removal; someone else joining is ignored', () => {
    expect(
      readTeamsActivity(
        activity({ membersAdded: undefined, membersRemoved: [{ id: BOT }] }),
        TENANT,
      ),
    ).toMatchObject({ ok: true, event: { kind: 'removed' } });
    expect(
      readTeamsActivity(
        activity({
          membersAdded: undefined,
          channelData: { tenant: { id: TENANT }, eventType: 'teamDeleted' },
        }),
        TENANT,
      ),
    ).toMatchObject({ ok: true, event: { kind: 'removed' } });
    expect(readTeamsActivity(activity({ membersAdded: [{ id: '29:bob' }] }), TENANT)).toEqual({
      ok: true,
      event: { kind: 'ignored', type: 'conversationUpdate' },
    });
    expect(readTeamsActivity(activity({ type: 'message' }), TENANT)).toEqual({
      ok: true,
      event: { kind: 'ignored', type: 'message' },
    });
  });

  it('REQ-462: another channel, another tenant, an unknown host or a bad conversation type is refused', () => {
    expect(readTeamsActivity(activity({ channelId: 'slack' }), TENANT)).toEqual({
      ok: false,
      reason: 'not_teams',
    });
    const other = '99999999-2222-3333-4444-555555555555';
    expect(
      readTeamsActivity(
        activity({
          channelData: { tenant: { id: other } },
          conversation: { id: 'x', conversationType: 'channel', tenantId: other },
        }),
        TENANT,
      ),
    ).toEqual({ ok: false, reason: 'other_tenant' });
    expect(
      readTeamsActivity(activity({ serviceUrl: 'https://evil.example.com/emea/' }), TENANT),
    ).toEqual({ ok: false, reason: 'service_url' });
    expect(
      readTeamsActivity(
        activity({ conversation: { id: 'x', conversationType: 'meeting', tenantId: TENANT } }),
        TENANT,
      ),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('REQ-462: names lose control and bidi characters and are capped', () => {
    const named = activity({
      channelData: {
        tenant: { id: TENANT },
        team: { id: 't', name: 'Fin‮ance\u0007' },
        channel: { id: 'c', name: 'x'.repeat(300) },
      },
    });
    const read = readTeamsActivity(named, TENANT);
    if (!read.ok || read.event.kind !== 'installed') throw new Error('expected an install');
    expect(read.event.name.startsWith('Fin ance / xxx')).toBe(true);
    expect(read.event.name).toHaveLength(200);
  });

  it('REQ-462: an Adaptive Card action from the approval card is a press by the Entra user', () => {
    const invoke = (action: unknown, from: Record<string, unknown> = {}) =>
      readTeamsActivity(
        activity({
          type: 'invoke',
          name: 'adaptiveCard/action',
          membersAdded: undefined,
          from: {
            id: '29:ana',
            name: 'Ana',
            aadObjectId: 'AAAAAAAA-0000-4000-8000-00000000000A',
            ...from,
          },
          value: { action, trigger: 'manual' },
        }),
        TENANT,
      );
    const data = { r: 'run_1', n: 'gate', t: 'Waiting\u202e here', reason: '  why  ' };
    expect(invoke({ type: 'Action.Execute', verb: 'relay.reject', data })).toEqual({
      ok: true,
      event: {
        kind: 'press',
        tenantId: TENANT,
        aadObjectId: 'aaaaaaaa-0000-4000-8000-00000000000a',
        userName: 'Ana',
        verb: 'reject',
        runId: 'run_1',
        nodeId: 'gate',
        text: 'Waiting here',
        reason: 'why',
      },
    });
    const refresh = invoke({
      type: 'Action.Execute',
      verb: 'relay.refresh',
      data: { r: 'run_1', n: 'gate' },
    });
    expect(refresh.ok && refresh.event.kind === 'press' ? refresh.event : null).toMatchObject({
      verb: 'refresh',
      text: null,
    });
    expect(invoke({ type: 'Action.Execute', verb: 'toString', data })).toEqual({
      ok: true,
      event: { kind: 'ignored', type: 'invoke' },
    });
    for (const bad of [
      invoke({ type: 'Action.Submit', verb: 'relay.approve', data }),
      invoke({ type: 'Action.Execute', verb: 'relay.approve', data: { r: 'x', n: 'gate' } }),
      invoke({ type: 'Action.Execute', verb: 'relay.approve', data }, { aadObjectId: undefined }),
      invoke({ type: 'Action.Execute', verb: 'relay.approve', data }, { aadObjectId: 'nope' }),
    ]) {
      expect(bad).toEqual({ ok: false, reason: 'malformed' });
    }
    // Other invokes, such as a message extension's, are not Relay's to answer.
    expect(
      readTeamsActivity(
        activity({ type: 'invoke', name: 'composeExtension/query', membersAdded: undefined }),
        TENANT,
      ),
    ).toEqual({ ok: true, event: { kind: 'ignored', type: 'invoke' } });
  });
});

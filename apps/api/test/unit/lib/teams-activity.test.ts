import { describe, expect, it } from 'vitest';
import {
  readTeamsActivity,
  TeamsActivityBody,
  teamsServiceUrl,
} from '../../../src/lib/teams-activity.js';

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

  it('REQ-462: only https on the Bot Connector hosts makes a service URL, normalised to end in a slash', () => {
    expect(teamsServiceUrl('https://smba.trafficmanager.net/amer')).toBe(
      'https://smba.trafficmanager.net/amer/',
    );
    expect(teamsServiceUrl('https://SMBA.trafficmanager.net:443/amer/')).toBe(
      'https://smba.trafficmanager.net/amer/',
    );
    for (const bad of [
      'http://smba.trafficmanager.net/amer/',
      'https://smba.trafficmanager.net.evil.com/',
      'https://user:pw@smba.trafficmanager.net/',
      'https://smba.trafficmanager.net:8443/',
      'https://smba.trafficmanager.net/amer/?x=1',
      'not a url',
    ]) {
      expect(teamsServiceUrl(bad), bad).toBeNull();
    }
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
});

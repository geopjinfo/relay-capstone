import { describe, expect, it } from 'vitest';
import {
  parseTeamsBotUrl,
  TeamsCardData,
  teamsBotUrl,
  teamsLineCard,
  teamsPendingCard,
  teamsServiceUrl,
} from '../../src/teams.js';

const SERVICE = 'https://smba.trafficmanager.net/emea/';
const CHANNEL = '19:general@thread.tacv2';

describe('Teams service URLs (REQ-462)', () => {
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

  it('REQ-462: a service URL path longer than the table holds is refused', () => {
    expect(teamsServiceUrl(`https://smba.trafficmanager.net/${'a'.repeat(254)}`)).not.toBeNull();
    expect(teamsServiceUrl(`https://smba.trafficmanager.net/${'a'.repeat(256)}`)).toBeNull();
  });

  it("REQ-462: a teams_bot URL is the Connector's activities address and reads back to its parts", () => {
    const url = teamsBotUrl(SERVICE, CHANNEL);
    expect(url).toBe(
      'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ageneral%40thread.tacv2/activities',
    );
    expect(parseTeamsBotUrl(url)).toEqual({ serviceUrl: SERVICE, conversationId: CHANNEL });
  });

  it('REQ-462: a teams_bot URL off the Connector hosts, in another spelling or another shape is refused', () => {
    for (const bad of [
      'https://evil.example.com/emea/v3/conversations/19%3Ax/activities',
      'http://smba.trafficmanager.net/emea/v3/conversations/19%3Ax/activities',
      'https://SMBA.trafficmanager.net/emea/v3/conversations/19%3Ax/activities',
      'https://smba.trafficmanager.net/emea/v3/conversations/19:x/activities',
      'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ax/activities?x=1',
      'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ax/members',
      'https://smba.trafficmanager.net/emea/v3/conversations/%E0%A4%A/activities',
      'https://smba.trafficmanager.net/emea/v3/conversations//activities',
      'https://smba.trafficmanager.net/emea/v3/conversations/../activities',
      'https://smba.trafficmanager.net/emea/v3/conversations/./activities',
    ]) {
      expect(parseTeamsBotUrl(bad), bad).toBeNull();
    }
  });
});

describe('Teams approval cards (REQ-462)', () => {
  it('REQ-462: a pending card carries a note and a link button when given, and its line capped at 500', () => {
    const long = 'x'.repeat(600);
    const c = teamsPendingCard(
      long,
      { r: 'run_1', n: 'gate' },
      {
        note: 'Link first.',
        linkUrl: 'https://relay.example.com/console/#/link/teams/abc',
      },
    );
    expect(c.body).toEqual([
      { type: 'TextBlock', text: long, wrap: true },
      { type: 'TextBlock', text: 'Link first.', wrap: true, color: 'attention' },
      expect.objectContaining({ type: 'Input.Text', id: 'reason' }),
    ]);
    const data = { r: 'run_1', n: 'gate', t: 'x'.repeat(500) };
    expect(c.refresh).toEqual({ action: { type: 'Action.Execute', verb: 'relay.refresh', data } });
    expect(c.actions).toEqual([
      {
        type: 'Action.OpenUrl',
        title: 'Link your account',
        url: 'https://relay.example.com/console/#/link/teams/abc',
      },
      { type: 'Action.Execute', title: 'Approve', verb: 'relay.approve', style: 'positive', data },
      { type: 'Action.Execute', title: 'Reject', verb: 'relay.reject', style: 'destructive', data },
    ]);
    expect(TeamsCardData.safeParse(data).success).toBe(true);
  });

  it('REQ-462: a line card has no actions and no refresh', () => {
    const c = teamsLineCard('one', 'two');
    expect(c).toEqual({
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        { type: 'TextBlock', text: 'one', wrap: true },
        { type: 'TextBlock', text: 'two', wrap: true },
      ],
    });
  });
});

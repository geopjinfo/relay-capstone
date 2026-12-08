import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { vendorLine } from '../../drills/support/vendor-round.js';
import { startVendorStandIn, type VendorStandIn } from '../../drills/support/vendor-stand-in.js';
import { isSkipped, vendors, vendorTarget, type Vendor } from '../../drills/support/vendors.js';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

const live = {
  RESEND_TEST_KEY: 're_abc123',
  SLACK_TEST_BOT_TOKEN: 'xoxb-1-2-abc',
  SLACK_TEST_CHANNEL: 'C123',
  GITHUB_DRILL_TOKEN: 'github_pat_x',
  GITHUB_DRILL_REPO: 'acme/drill',
};

const ready = (env: Record<string, string>): Vendor[] =>
  vendors(env, 'http://127.0.0.1:1').filter((v): v is Vendor => !isSkipped(v));

let standIn: VendorStandIn | undefined;
afterEach(async () => {
  await standIn?.close();
  standIn = undefined;
});

describe('vendor drill settings (REQ-592)', () => {
  it('REQ-592: a live vendor with its env sends to the vendor itself, never to the stand-in', () => {
    expect(ready(live).map((v) => [v.name, v.target, v.origin])).toEqual([
      ['resend', 'live', 'https://api.resend.com'],
      ['slack', 'live', 'https://slack.com'],
      ['github', 'live', 'https://api.github.com'],
    ]);
  });

  it('REQ-592: a missing key skips just that vendor, and the report says what to set', () => {
    const planned = vendors({ RESEND_TEST_KEY: 're_abc123' }, 'http://127.0.0.1:1');
    expect(planned.map((v) => (isSkipped(v) ? 'skipped' : v.name))).toEqual([
      'resend',
      'skipped',
      'skipped',
    ]);
    const slack = planned[1];
    if (slack === undefined) throw new Error('no slack');
    const line = vendorLine(slack, 3, []);
    expect(Object.keys(line)).toEqual(['vendor', 'skipped']);
    expect(String(line['skipped'])).toContain('SLACK_TEST_BOT_TOKEN');
  });

  it('REQ-592: refuses a key of the wrong kind or a bad target before anything is sent', () => {
    expect(() => vendors({ ...live, RESEND_TEST_KEY: 'sk_live_1' }, '')).toThrow(/re_/);
    expect(() => vendors({ ...live, SLACK_TEST_BOT_TOKEN: 'xoxp-user' }, '')).toThrow(/xoxb-/);
    expect(() => vendors({ ...live, GITHUB_DRILL_REPO: 'https://github.com/a/b' }, '')).toThrow(
      /owner\/name/,
    );
    expect(() => vendorTarget({ RELAY_DRILL_TARGET: 'https://evil.test' }, 'slack')).toThrow(
      /live or stand-in/,
    );
    expect(
      vendorTarget({ RELAY_DRILL_TARGET: 'stand-in', SLACK_DRILL_TARGET: 'live' }, 'slack'),
    ).toBe('live');
  });

  it('REQ-592: the report counts duplicates past the first effect and is complete only when every round held', () => {
    const [resend] = ready(live);
    if (resend === undefined) throw new Error('no resend');
    expect(
      vendorLine(resend, 2, [
        { effects: 1, ok: true },
        { effects: 2, ok: true },
      ]),
    ).toMatchObject({ kills: 2, effects: 3, duplicates: 1, complete: true });
    expect(vendorLine(resend, 2, [{ effects: 1, ok: true }])).toMatchObject({ complete: false });
  });

  it("REQ-592: the stand-ins copy each vendor's dedupe: Resend replays a key, Slack and GitHub act every time", async () => {
    standIn = await startVendorStandIn('t');
    const post = (path: string, body: unknown, key = 'k1') =>
      fetch(`${standIn?.origin ?? ''}${path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer t',
          'content-type': 'application/json',
          'idempotency-key': key,
          'user-agent': 'x',
        },
        body: JSON.stringify(body),
      });
    const a: unknown = await (await post('/emails', { subject: 's' })).json();
    const b: unknown = await (await post('/emails', { subject: 's' })).json();
    expect(b).toEqual(a);
    await post('/api/chat.postMessage', { channel: 'C', text: 't' });
    await post('/api/chat.postMessage', { channel: 'C', text: 't' });
    await post('/repos/a/b/issues', { title: 't', labels: ['x'] });
    await post('/repos/a/b/issues', { title: 't', labels: ['x'] });
    expect(standIn.posts()).toEqual({ resend: 2, slack: 2, github: 2 });
    const unauth = await fetch(`${standIn.origin}/emails`, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);
  });

  it('REQ-592: the drill runs only by hand, and its e2e twin runs on every PR', () => {
    const scripts: unknown = JSON.parse(read('package.json'));
    const s: unknown =
      typeof scripts === 'object' && scripts !== null ? Reflect.get(scripts, 'scripts') : {};
    if (typeof s !== 'object' || s === null) throw new Error('no scripts');
    expect(Reflect.get(s, 'drill:vendors')).toBe(
      'vitest run --mode drills --project root:drills test/drills/vendors.drill.ts',
    );
    expect(read('.github/workflows/ci.yml')).not.toMatch(
      /drill:vendors|RESEND_TEST_KEY|SLACK_TEST/,
    );
  });
});

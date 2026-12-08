import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { startLossyRelay } from '../../drills/support/lossy-relay.js';
import {
  drillReport,
  lostAnswerLines,
  vendorLine,
  vendorRound,
} from '../../drills/support/vendor-round.js';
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
    for (const path of [
      '.github/workflows/ci.yml',
      'scripts/ci-local.sh',
      'scripts/gate-graded.sh',
    ]) {
      expect(read(path), path).not.toMatch(
        /drill:vendors|vendors\.drill|RESEND_TEST_KEY|SLACK_TEST|GITHUB_DRILL/,
      );
    }
    // `pnpm test` and graded never collect *.drill.ts; only `--mode drills` adds that project.
    expect(read('vitest.config.ts')).toContain("DRILL_TESTS = 'test/drills/**/*.drill.ts'");
  });

  it('REQ-592: the report is complete only when a vendor ran and every vendor that ran held, and never holds a key', () => {
    const planned = vendors(
      { ...live, SLACK_TEST_BOT_TOKEN: '', SLACK_TEST_CHANNEL: '' },
      'http://127.0.0.1:1',
    );
    const held = new Map([
      ['resend', [{ effects: 1, ok: true }]],
      ['github', [{ effects: 2, ok: true }]],
    ]);
    const lost = [{ vendor: 'resend', mode: 'retried', complete: true }];
    const report = drillReport({ req: 'REQ-592' }, planned, 1, held, new Map(), lost);
    expect(report['complete']).toBe(true);
    // Part two left out (a filtered run) is not a complete run.
    expect(drillReport({}, planned, 1, held)['complete']).toBe(false);
    const text = JSON.stringify(report);
    for (const secret of ['re_abc123', 'xoxb-1-2-abc', 'github_pat_x'])
      expect(text).not.toContain(secret);
    expect(
      drillReport({}, planned, 1, held, new Map([['github', 'GET /issues answered 500']])),
    ).toMatchObject({ complete: false });
    expect(drillReport({}, vendors({}, 'http://127.0.0.1:1'), 1, new Map())).toMatchObject({
      complete: false,
    });
  });

  it('REQ-592: a failed round still counts and cleans up what it made, and reports the first error', async () => {
    const [slack] = ready({ ...live, RESEND_TEST_KEY: '', GITHUB_DRILL_TOKEN: '' });
    if (slack === undefined) throw new Error('no slack');
    const cleaned: string[][] = [];
    const vendor: Vendor = {
      ...slack,
      effects: () => Promise.resolve(['1.0', '2.0']),
      cleanup: (ids) => {
        cleaned.push([...ids]);
        return Promise.reject(new Error('cleanup refused'));
      },
    };
    const drill = { killAfterFirstCall: () => Promise.reject(new Error('trigger answered 500')) };
    await expect(vendorRound(drill, vendor, 0)).rejects.toThrow('trigger answered 500');
    expect(cleaned).toEqual([['1.0', '2.0']]);
  });

  it('REQ-592: clean-up tries every id and fails loudly when Slack refuses a delete', async () => {
    standIn = await startVendorStandIn('stand-in-token');
    const [slack, github] = vendors(
      { RELAY_DRILL_TARGET: 'stand-in', RESEND_DRILL_TARGET: 'live' },
      standIn.origin,
    ).filter((v): v is Vendor => !isSkipped(v));
    if (slack === undefined || github === undefined) throw new Error('vendors missing');
    await expect(slack.cleanup(['1.000001', '2.000002'])).rejects.toThrow(/1\.000001.*2\.000002/);
    // GitHub counts by title, so an issue whose labels were dropped is still found.
    const send = (title: string) =>
      fetch(`${standIn?.origin ?? ''}/repos/acme/drill/issues`, {
        method: 'POST',
        headers: { authorization: 'Bearer stand-in-token', 'user-agent': 'x' },
        body: JSON.stringify({ title }),
      });
    await send('Relay drill t1');
    await send('Relay drill t2');
    await send('Relay drill t1');
    expect(await github.effects('t1', 0)).toEqual(['1', '3']);
    await github.cleanup(['1', '3']);
  });

  it('REQ-592: the lossy relay lets the send land, then drops the answer; lookups pass through', async () => {
    standIn = await startVendorStandIn('stand-in-token');
    const relay = await startLossyRelay(standIn.origin);
    try {
      const headers = {
        authorization: 'Bearer stand-in-token',
        'content-type': 'application/json',
        'user-agent': 'x',
      };
      relay.loseNextAnswers(1);
      await expect(
        fetch(`${relay.origin}/api/chat.postMessage`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ channel: 'C', text: 'Relay drill t' }),
        }),
      ).rejects.toThrow();
      expect(relay.lost()).toBe(1);
      expect(standIn.posts().slack).toBe(1);
      const history = await fetch(`${relay.origin}/api/conversations.history?channel=C&oldest=0`, {
        headers,
      });
      expect(history.status).toBe(200);
      const answered = await fetch(`${relay.origin}/repos/a/b/issues`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 't' }),
      });
      expect(answered.status).toBe(201);
      expect(relay.lost()).toBe(1);
    } finally {
      await relay.close();
    }
  });

  it('REQ-592: the lost-answer lines count per mode, and any incomplete one makes the run incomplete', () => {
    const [slack] = ready({ ...live, RESEND_TEST_KEY: '', GITHUB_DRILL_TOKEN: '' });
    if (slack === undefined) throw new Error('no slack');
    const lines = lostAnswerLines(
      slack,
      2,
      ['retried', 'checked_first'],
      new Map([
        [
          'retried',
          [
            { effects: 2, ok: true },
            { effects: 2, ok: true },
          ],
        ],
        [
          'checked_first',
          [
            { effects: 1, ok: true },
            { effects: 1, ok: true },
          ],
        ],
      ]),
    );
    expect(lines).toEqual([
      { vendor: 'slack', mode: 'retried', rounds: 2, effects: 4, duplicates: 2, complete: true },
      {
        vendor: 'slack',
        mode: 'checked_first',
        rounds: 2,
        effects: 2,
        duplicates: 0,
        complete: true,
      },
    ]);
    const planned = [slack];
    const held = new Map([
      [
        'slack',
        [
          { effects: 2, ok: true },
          { effects: 2, ok: true },
        ],
      ],
    ]);
    expect(drillReport({}, planned, 2, held, new Map(), lines)['complete']).toBe(true);
    const failed = lostAnswerLines(
      slack,
      2,
      ['retried', 'checked_first'],
      new Map([['retried', [{ effects: 2, ok: true }]]]),
      'relay could not reach',
    );
    expect(failed).toMatchObject([
      { mode: 'retried', rounds: 1, complete: false, failure: 'relay could not reach' },
      { mode: 'checked_first', rounds: 0, complete: false },
    ]);
    expect(drillReport({}, planned, 2, held, new Map(), failed)['complete']).toBe(false);
  });
});

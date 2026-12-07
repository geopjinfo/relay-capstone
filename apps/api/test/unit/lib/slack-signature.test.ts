import { describe, expect, it } from 'vitest';
import {
  checkSlackSignature,
  signSlackRequest,
  SLACK_SIGNATURE_WINDOW_SECONDS,
} from '../../../src/lib/slack-signature.js';

// The worked example from Slack's "Verifying requests from Slack" guide.
const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const TS = '1531420618';
const BODY =
  'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
const SIG = 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503';
const NOW = Number(TS);

describe('slack signature', () => {
  it("REQ-461: accepts Slack's documented example and signs it the same way", () => {
    expect(checkSlackSignature(SECRET, TS, SIG, BODY, NOW)).toBe('ok');
    expect(signSlackRequest(SECRET, NOW, BODY)).toBe(SIG);
  });

  it('REQ-461: reports a missing timestamp or signature as missing', () => {
    expect(checkSlackSignature(SECRET, undefined, SIG, BODY, NOW)).toBe('missing');
    expect(checkSlackSignature(SECRET, TS, undefined, BODY, NOW)).toBe('missing');
  });

  it('REQ-461: refuses a changed body, a wrong secret or a malformed header', () => {
    expect(checkSlackSignature(SECRET, TS, SIG, `${BODY}x`, NOW)).toBe('invalid');
    expect(checkSlackSignature('other', TS, SIG, BODY, NOW)).toBe('invalid');
    expect(checkSlackSignature(SECRET, TS, SIG.toUpperCase(), BODY, NOW)).toBe('invalid');
    expect(checkSlackSignature(SECRET, TS, 'v1=' + SIG.slice(3), BODY, NOW)).toBe('invalid');
    expect(checkSlackSignature(SECRET, '15314e5', SIG, BODY, NOW)).toBe('invalid');
  });

  it('REQ-461: refuses a timestamp outside the 5 minute window either way', () => {
    const w = SLACK_SIGNATURE_WINDOW_SECONDS;
    expect(checkSlackSignature(SECRET, TS, SIG, BODY, NOW + w)).toBe('ok');
    expect(checkSlackSignature(SECRET, TS, SIG, BODY, NOW - w)).toBe('ok');
    expect(checkSlackSignature(SECRET, TS, SIG, BODY, NOW + w + 1)).toBe('invalid');
    expect(checkSlackSignature(SECRET, TS, SIG, BODY, NOW - w - 1)).toBe('invalid');
  });
});

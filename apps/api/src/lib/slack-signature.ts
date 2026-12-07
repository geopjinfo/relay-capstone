import { createHmac, timingSafeEqual } from 'node:crypto';

/** Slack's replay window: a request signed more than this far from now is refused. */
export const SLACK_SIGNATURE_WINDOW_SECONDS = 300;

export type SlackSignatureCheck = 'ok' | 'missing' | 'invalid';

/**
 * Slack's request signature (REQ-461): `v0=` and the hex HMAC-SHA256 of `v0:{timestamp}:{body}`
 * under the app's signing secret, over the body's exact bytes. The timestamp is checked first,
 * so an old signed request can't be replayed later.
 */
export function checkSlackSignature(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowSeconds: number,
): SlackSignatureCheck {
  if (timestamp === undefined || signature === undefined) return 'missing';
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(signature)) return 'invalid';
  if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_SIGNATURE_WINDOW_SECONDS) return 'invalid';
  const expected = createHmac('sha256', secret)
    .update(`v0:${timestamp}:${rawBody}`, 'utf8')
    .digest();
  const given = Buffer.from(signature.slice(3), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? 'ok' : 'invalid';
}

/** Signs a body as Slack does; for the tests and the local stand-in that plays Slack. */
export function signSlackRequest(secret: string, timestamp: number, rawBody: string): string {
  return `v0=${createHmac('sha256', secret)
    .update(`v0:${String(timestamp)}:${rawBody}`, 'utf8')
    .digest('hex')}`;
}

import { createHmac, timingSafeEqual } from 'node:crypto';

/** What an emailed approval link may do (REQ-464): one decision on one gate, for one address. */
export interface ApprovalLinkClaims {
  readonly runId: string;
  readonly nodeId: string;
  /** The gate's step_seq, so a link from an earlier loop pass can't decide a later one. */
  readonly stepSeq: number;
  readonly decision: 'approve' | 'reject';
  /** The address the email went to, lowercased; only the user with this email may use it. */
  readonly email: string;
  /** Unix seconds. */
  readonly expiresAt: number;
}

/** No link lives longer than this, whatever the signer asked for. */
export const APPROVAL_LINK_MAX_SECONDS = 7 * 24 * 3_600;
export const APPROVAL_LINK_MAX_CHARS = 2_048;

const b64 = (data: Buffer | string) => Buffer.from(data).toString('base64url');
const mac = (secret: string, body: string) =>
  createHmac('sha256', secret).update(`relay.approval-link.v1.${body}`).digest();

export function signApprovalLink(secret: string, claims: ApprovalLinkClaims): string {
  const body = b64(
    JSON.stringify({
      v: 1,
      run: claims.runId,
      node: claims.nodeId,
      seq: claims.stepSeq,
      d: claims.decision,
      to: claims.email.toLowerCase(),
      exp: claims.expiresAt,
    }),
  );
  return `${body}.${b64(mac(secret, body))}`;
}

export type ApprovalLinkCheck =
  | { readonly ok: true; readonly claims: ApprovalLinkClaims }
  | { readonly ok: false; readonly reason: 'malformed' | 'signature' | 'expired' };

const field = (o: object, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, key) ? Reflect.get(o, key) : undefined;

/**
 * Checks the signature before reading the body, so a forged token never reaches the parser's
 * edge cases.
 */
export function verifyApprovalLink(
  secret: string,
  token: string,
  nowSeconds: number,
): ApprovalLinkCheck {
  if (token.length > APPROVAL_LINK_MAX_CHARS) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  const [body, sig] = parts;
  if (parts.length !== 2 || body === undefined || sig === undefined) {
    return { ok: false, reason: 'malformed' };
  }
  const given = Buffer.from(sig, 'base64url');
  const want = mac(secret, body);
  // Node's decoder skips stray characters, so insist on the one spelling the signer writes.
  if (b64(given) !== sig || given.length !== want.length || !timingSafeEqual(given, want)) {
    return { ok: false, reason: 'signature' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'malformed' };
  const [v, run, node, seq, d, to, exp] = ['v', 'run', 'node', 'seq', 'd', 'to', 'exp'].map((k) =>
    field(raw, k),
  );
  if (
    v !== 1 ||
    typeof run !== 'string' ||
    typeof node !== 'string' ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    (d !== 'approve' && d !== 'reject') ||
    typeof to !== 'string' ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (exp <= nowSeconds) return { ok: false, reason: 'expired' };
  // Only a misconfigured signer writes this, so it isn't reported as an ordinary expiry.
  if (exp > nowSeconds + APPROVAL_LINK_MAX_SECONDS) return { ok: false, reason: 'malformed' };
  return {
    ok: true,
    claims: { runId: run, nodeId: node, stepSeq: seq, decision: d, email: to, expiresAt: exp },
  };
}

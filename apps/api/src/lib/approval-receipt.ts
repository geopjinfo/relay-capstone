import { createHash } from 'node:crypto';

/** What one receipt covers (REQ-383); the same shape is built to write and to verify. */
export interface ReceiptFields {
  readonly runId: string;
  readonly chainIndex: number;
  readonly prevReceiptSha256: string | null;
  readonly approvalId: string;
  readonly stepSeq: number;
  readonly contextSha256: string;
  readonly decision: 'approved' | 'rejected';
  readonly decidedBy: string;
  readonly decidedVia: string | null;
  readonly decidedAt: Date;
  readonly contextVerified: boolean;
}

/**
 * RFC 8785 canonical JSON for the flat objects hashed here. It refuses any other value rather than
 * guessing: a Date would write as `{}` and an undefined key would vanish, and either would make
 * the stored hash unverifiable (D-1762).
 */
export function strictCanonicalJson(value: unknown, nested = false): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (!nested && isLiteralObject(value)) {
    const entries = Object.keys(value)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => `${JSON.stringify(k)}:${strictCanonicalJson(value[k], true)}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError('only a flat object of strings, safe integers, booleans and null is hashed');
}

function isLiteralObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The gate as served: its id, its step and its message, fixed once the gate opens. */
export function approvalContextSha256(gate: {
  readonly id: string;
  readonly stepSeq: number;
  readonly message: string;
}): string {
  return sha256Hex(
    strictCanonicalJson({
      v: 1,
      approval_id: gate.id,
      step_seq: gate.stepSeq,
      message: gate.message,
    }),
  );
}

export function receiptSha256(r: ReceiptFields): string {
  return sha256Hex(
    strictCanonicalJson({
      v: 1,
      run_id: r.runId,
      chain_index: r.chainIndex,
      prev: r.prevReceiptSha256 ?? null,
      approval_id: r.approvalId,
      step_seq: r.stepSeq,
      context_sha256: r.contextSha256,
      decision: r.decision,
      decided_by: r.decidedBy,
      decided_via: r.decidedVia ?? null,
      decided_at: r.decidedAt.toISOString(),
      context_verified: r.contextVerified,
    }),
  );
}

export interface ChainCheck {
  readonly consistent: boolean;
  /** The first link whose hash, index or back-link doesn't hold; null when all do. */
  readonly brokenAt: number | null;
}

/**
 * Recomputes each link, oldest first. "Consistent" is all it can say: every input is in the row,
 * so a whole rewritten tail would still pass; the decision audit rows anchor the real hashes.
 */
export function checkChain(
  receipts: readonly (ReceiptFields & { readonly receiptSha256: string })[],
): ChainCheck {
  let prev: string | null = null;
  for (const [i, r] of receipts.entries()) {
    if (
      r.chainIndex !== i + 1 ||
      r.prevReceiptSha256 !== prev ||
      receiptSha256(r) !== r.receiptSha256
    )
      return { consistent: false, brokenAt: r.chainIndex };
    prev = r.receiptSha256;
  }
  return { consistent: true, brokenAt: null };
}

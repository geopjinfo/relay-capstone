import { describe, expect, it } from 'vitest';
import {
  approvalContextSha256,
  checkChain,
  receiptSha256,
  strictCanonicalJson,
  type ReceiptFields,
} from '../../../src/lib/approval-receipt.js';

const link = (over: Partial<ReceiptFields> = {}): ReceiptFields => ({
  runId: 'run_1',
  chainIndex: 1,
  prevReceiptSha256: null,
  approvalId: 'apr_1',
  stepSeq: 3,
  contextSha256: 'a'.repeat(64),
  decision: 'approved',
  decidedBy: 'usr_1',
  decidedVia: 'session',
  decidedAt: new Date('2026-12-08T12:00:00.123Z'),
  contextVerified: true,
  ...over,
});

const chainOf = (fields: readonly ReceiptFields[]) => {
  let prev: string | null = null;
  return fields.map((f, i) => {
    const r = { ...f, chainIndex: i + 1, prevReceiptSha256: prev };
    const sealed = { ...r, receiptSha256: receiptSha256(r) };
    prev = sealed.receiptSha256;
    return sealed;
  });
};

describe('approval receipt hashing (REQ-383)', () => {
  it('REQ-383: the context hash is sha256 of the RFC 8785 form of id, step and message', () => {
    // Computed outside Node from {"approval_id":"apr_1","message":"Refund é 500 — ok","step_seq":3,"v":1}.
    expect(approvalContextSha256({ id: 'apr_1', stepSeq: 3, message: 'Refund é 500 — ok' })).toBe(
      '3c3fad39e0144c2b522855a8afe647a157a9581d2c4c12ba1a63318e12805f66',
    );
  });

  it('REQ-383: canonical JSON sorts keys by code unit and refuses values it cannot write exactly', () => {
    expect(strictCanonicalJson({ b: 1, a: 'x', B: null, é: true })).toBe(
      '{"B":null,"a":"x","b":1,"é":true}',
    );
    expect(() => strictCanonicalJson({ t: new Date() })).toThrow(TypeError);
    expect(() => strictCanonicalJson({ u: undefined })).toThrow(TypeError);
    expect(() => strictCanonicalJson({ n: 1.5 })).toThrow(TypeError);
    expect(() => strictCanonicalJson({ o: { p: 1 } })).toThrow(TypeError);
    expect(() => strictCanonicalJson(new Date())).toThrow(TypeError);
  });

  it('REQ-383: a receipt hash changes with every field it covers', () => {
    const base = receiptSha256(link());
    expect(receiptSha256(link())).toBe(base);
    for (const over of [
      { decision: 'rejected' as const },
      { decidedBy: 'usr_2' },
      { decidedVia: null },
      { decidedAt: new Date('2026-12-08T12:00:00.124Z') },
      { contextVerified: false },
      { stepSeq: 4 },
      { approvalId: 'apr_2' },
    ]) {
      expect(receiptSha256(link(over))).not.toBe(base);
    }
  });

  it('REQ-383: a chain built link by link checks as consistent', () => {
    const chain = chainOf([link(), link({ approvalId: 'apr_2', stepSeq: 7 })]);
    expect(checkChain(chain)).toEqual({ consistent: true, brokenAt: null });
    expect(checkChain([])).toEqual({ consistent: true, brokenAt: null });
  });

  it('REQ-383: an edited row, a missing link or a wrong back-link is found at its index', () => {
    const chain = chainOf([link(), link({ approvalId: 'apr_2' }), link({ approvalId: 'apr_3' })]);
    const [first, second, third] = chain;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error('short');
    expect(checkChain([first, { ...second, decidedBy: 'mallory' }, third])).toEqual({
      consistent: false,
      brokenAt: 2,
    });
    expect(checkChain([first, third])).toEqual({ consistent: false, brokenAt: 3 });
    expect(
      checkChain([first, second, { ...third, prevReceiptSha256: first.receiptSha256 }]),
    ).toEqual({ consistent: false, brokenAt: 3 });
  });
});

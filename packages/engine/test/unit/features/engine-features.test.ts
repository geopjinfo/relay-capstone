import { describe, expect, it } from 'vitest';
import { ENGINE_FEATURES, requiredFeatures } from '../../../src/features/engine-features.js';

describe('engine features (REQ-223b)', () => {
  it('REQ-223b: a run with pinned secrets needs secret_refs; one without needs nothing', () => {
    expect(requiredFeatures({ secretPins: { API_TOKEN: 3 } })).toEqual(['secret_refs']);
    expect(requiredFeatures({ secretPins: {} })).toEqual([]);
    expect(requiredFeatures({})).toEqual([]);
  });

  it('REQ-265: a run whose job carries priority credit needs priority_credit, sorted with the rest', () => {
    expect(requiredFeatures({ priorityCredit: true })).toEqual(['priority_credit']);
    expect(requiredFeatures({ priorityCredit: false })).toEqual([]);
    expect(requiredFeatures({ secretPins: { A: 1 }, priorityCredit: true })).toEqual([
      'priority_credit',
      'secret_refs',
    ]);
  });

  it('REQ-223b: every feature a run can need is a known feature name', () => {
    for (const f of requiredFeatures({ secretPins: { A: 1 } })) {
      expect(ENGINE_FEATURES).toContain(f);
    }
  });
});

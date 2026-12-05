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

  it('REQ-460: a run with pinned connections needs connection_refs; an empty pin map needs nothing', () => {
    expect(requiredFeatures({ connectionPins: { crm: 2 } })).toEqual(['connection_refs']);
    expect(requiredFeatures({ connectionPins: {} })).toEqual([]);
    expect(requiredFeatures({ connectionPins: { crm: 1 }, secretPins: { A: 1 } })).toEqual([
      'connection_refs',
      'secret_refs',
    ]);
  });

  it('REQ-223b: every feature a run can need is a known feature name', () => {
    for (const f of requiredFeatures({ secretPins: { A: 1 } })) {
      expect(ENGINE_FEATURES).toContain(f);
    }
  });

  it('REQ-238: source and handler snapshots require failure routing support', () => {
    expect(ENGINE_FEATURES).toContain('failure_routing');
    const trigger = { type: 'manual' };
    expect(requiredFeatures({ snapshot: { trigger } })).toEqual([]);
    expect(
      requiredFeatures({ snapshot: { trigger, on_failure: { workflow_id: 'wf_handler' } } }),
    ).toEqual(['failure_routing']);
    // Re-running a handler uses the manual trigger type on the run but retains the snapshot.
    const snapshot = { trigger: { type: 'on_failure' } };
    expect(requiredFeatures({ snapshot, triggerType: 'manual' })).toEqual(['failure_routing']);
    expect(requiredFeatures({ triggerType: 'on_failure' })).toEqual(['failure_routing']);
  });

  it('REQ-497: a run whose snapshot holds a code step needs code_step; a pack-only run does not', () => {
    expect(ENGINE_FEATURES).toContain('code_step');
    const trigger = { type: 'manual' };
    const node = (type: string) => ({ id: type, type, params: {}, next: null });
    expect(requiredFeatures({ snapshot: { trigger, nodes: [node('notify')] } })).toEqual([]);
    expect(
      requiredFeatures({
        snapshot: { trigger, nodes: [node('notify'), node('code')] },
        secretPins: { A: 1 },
      }),
    ).toEqual(['code_step', 'secret_refs']);
  });
});

import { describe, expect, it } from 'vitest';
import { EXTENSION_NODE_TYPES } from '../../../src/catalog/catalog.js';
import {
  ENGINE_FEATURES,
  EXTENSION_STEP_FEATURES,
  requiredFeatures,
} from '../../../src/features/engine-features.js';

describe('engine features (REQ-223b)', () => {
  it('REQ-223b: a run with pinned secrets needs secret_refs; one without needs nothing', () => {
    expect(requiredFeatures({ secretPins: { API_TOKEN: 3 } })).toEqual(['secret_refs']);
    expect(requiredFeatures({ secretPins: {} })).toEqual([]);
    expect(requiredFeatures({})).toEqual([]);
  });

  it('REQ-384: a run whose tenant bound a secret needs secret_bindings too; a tenant run that bound nothing does not', () => {
    expect(
      requiredFeatures({
        secretPins: { STRIPE_KEY: 7 },
        secretAliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
      }),
    ).toEqual(['secret_bindings', 'secret_refs']);
    expect(requiredFeatures({ secretPins: { STRIPE_KEY: 2 }, secretAliases: {} })).toEqual([
      'secret_refs',
    ]);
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

  it('REQ-284, REQ-623: a run holding wait_event or match_input steps needs each one feature, once', () => {
    expect(ENGINE_FEATURES).toEqual(
      expect.arrayContaining(['wait_event_step', 'match_input_step']),
    );
    const trigger = { type: 'manual' };
    const node = (id: string, type: string) => ({ id, type, params: {}, next: null });
    expect(
      requiredFeatures({
        snapshot: { trigger, nodes: [node('a', 'wait_event'), node('b', 'wait_event')] },
      }),
    ).toEqual(['wait_event_step']);
    expect(
      requiredFeatures({
        snapshot: {
          trigger,
          nodes: [node('a', 'match_input'), node('b', 'code'), node('c', 'wait_event')],
        },
      }),
    ).toEqual(['code_step', 'match_input_step', 'wait_event_step']);
  });

  it('REQ-626: a run holding a send_email step needs send_email_step', () => {
    const trigger = { type: 'manual' };
    const node = (id: string, type: string) => ({ id, type, params: {}, next: null });
    expect(requiredFeatures({ snapshot: { trigger, nodes: [node('a', 'send_email')] } })).toEqual([
      'send_email_step',
    ]);
  });

  it('REQ-284, REQ-623: every extension node type has an engine feature a run can need', () => {
    for (const type of EXTENSION_NODE_TYPES) {
      expect(ENGINE_FEATURES).toContain(EXTENSION_STEP_FEATURES[type]);
    }
  });
});

import { describe, expect, it } from 'vitest';
import type { CatalogNode, SimulateRequest, SimulationEvent } from '@relay/contract';
import {
  caseFromRun,
  sendingNodes,
  TEST_CASE_NAME,
} from '../../../src/simulator/test-case-draft.js';

const DEFINITION: SimulateRequest['definition'] = {
  id: 'wf_t',
  name: 'T',
  trigger: { type: 'webhook' },
  entry: 'classify',
  limits: { max_steps: 20, timeout_seconds: 60, max_ai_tokens: 1000 },
  nodes: [
    { id: 'classify', type: 'ai', params: {} },
    { id: 'lookup', type: 'http_request', params: { method: 'GET', url: 'https://x.test' } },
    { id: 'notify', type: 'http_request', params: { method: 'POST', url: 'https://x.test' } },
    { id: 'reply', type: 'send_email', params: {} },
  ],
};

const node = (type: string, side_effect: boolean): CatalogNode => ({
  type,
  source: 'pack',
  description: null,
  side_effect,
  requires_approval: false,
  branches: [],
  params_schema: {},
  templatable: [],
  output_schema: null,
  output_schema_param: null,
  ui: null,
});
const CATALOG = [node('ai', false), node('http_request', true), node('send_email', true)];

const step = (
  node_id: string,
  status: 'succeeded' | 'failed' | 'retry',
  seq: number,
): SimulationEvent => ({
  type: 'step',
  seq,
  node_id,
  node_type: 'x',
  attempt: 1,
  status,
  input: {},
  sent: [],
  at_ms: seq,
});

describe('test case from a simulation (REQ-337)', () => {
  it('REQ-337: a side-effect step sends, except an http_request GET, which reads', () => {
    expect([...sendingNodes(DEFINITION, CATALOG)]).toEqual(['notify', 'reply']);
  });

  it('REQ-337: the case keeps the run’s fixtures and expects its end, path and sends', () => {
    const body: SimulateRequest = {
      definition: DEFINITION,
      trigger: { body: { message: 'refund please' } },
      approvals: { gate: 'approve' },
    };
    const events: SimulationEvent[] = [
      step('classify', 'succeeded', 1),
      step('lookup', 'succeeded', 2),
      step('notify', 'retry', 3),
      step('notify', 'failed', 3),
      { type: 'end', status: 'failed', node_id: 'notify', steps_executed: 3, at_ms: 4 },
    ];
    expect(caseFromRun(body, events, sendingNodes(DEFINITION, CATALOG))).toEqual({
      trigger: { body: { message: 'refund please' } },
      approvals: { gate: 'approve' },
      expect: { status: 'failed', path: ['classify', 'lookup'], sends: ['notify'] },
    });
  });

  it('REQ-337: without the catalog the case leaves sends out rather than guess', () => {
    const events: SimulationEvent[] = [
      step('classify', 'succeeded', 1),
      { type: 'end', status: 'succeeded', steps_executed: 1, at_ms: 2 },
    ];
    expect(caseFromRun({ definition: DEFINITION }, events, null)).toEqual({
      expect: { status: 'succeeded', path: ['classify'] },
    });
  });

  it('REQ-337: a case name is a file name, letters, digits, _ or -', () => {
    expect(TEST_CASE_NAME.test('refund-goes_to-approval1')).toBe(true);
    for (const bad of ['', 'has space', 'dot.json', 'a/b', 'x'.repeat(101)])
      expect(TEST_CASE_NAME.test(bad)).toBe(false);
  });
});

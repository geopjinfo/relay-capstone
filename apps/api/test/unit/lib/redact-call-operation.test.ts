import { REDACTED } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { redactDefinition, restoreRedacted } from '../../../src/lib/redact.js';

const call = (params: Record<string, unknown>): WorkflowDefinition => ({
  id: 'wf_call',
  name: 'Call',
  trigger: { type: 'manual' },
  entry: 'call',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'call',
      type: 'call_operation',
      params: {
        integration: 'Pay',
        version: 1,
        operation: 'create_charge',
        method: 'POST',
        ...params,
      },
      next: null,
    },
  ],
});

describe('call_operation header redaction (REQ-494)', () => {
  const stored = call({ header: { 'x-api-key': 'sk_live', 'x-tag': 'relay' } });

  it('REQ-494: a served definition hides credential header params and keeps the rest', () => {
    expect(redactDefinition(stored).nodes[0]?.params?.['header']).toEqual({
      'x-api-key': REDACTED,
      'x-tag': 'relay',
    });
  });

  it('REQ-494: a PUT of the redacted value keeps the stored one only for the same pinned operation', () => {
    const back = call({ header: { 'x-api-key': REDACTED, 'x-tag': 'relay' } });
    const kept = restoreRedacted(back, stored);
    expect(kept.ok && kept.definition.nodes[0]?.params?.['header']).toEqual({
      'x-api-key': 'sk_live',
      'x-tag': 'relay',
    });
    const moved = call({ version: 2, header: { 'x-api-key': REDACTED } });
    expect(restoreRedacted(moved, stored)).toMatchObject({
      ok: false,
      path: 'body.nodes.0.params.header.x-api-key',
    });
  });
});

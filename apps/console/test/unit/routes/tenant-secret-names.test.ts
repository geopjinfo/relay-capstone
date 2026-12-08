import { TENANT_PATTERN, type WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { referencedSecretNames, TENANT } from '../../../src/routes/tenant-secret-names.js';
import { workflowFor } from '../../support/fixtures.js';

describe('tenant secret names (REQ-384)', () => {
  it('REQ-384: the console tenant pattern is the contract’s', () => {
    expect(TENANT.source).toBe(TENANT_PATTERN.source);
    expect(TENANT.flags).toBe(TENANT_PATTERN.flags);
  });

  it('REQ-384: lists each well-formed secret reference once, sorted, from any depth of params', () => {
    const base = workflowFor('wf_expense_approval').definition;
    const [first, ...rest] = base.nodes;
    if (first === undefined) throw new Error('no nodes');
    const def: WorkflowDefinition = {
      ...base,
      nodes: [
        {
          ...first,
          params: {
            headers: { a: { $secret: 'ZED' }, b: { $secret: 'ALPHA' } },
            body: [
              { deep: { $secret: 'ZED' } },
              { $secret: 'X', more: { $secret: 'INSIDE' } },
              { $secret: 3 },
              { $secret: '9bad' },
            ],
          },
        },
        ...rest,
      ],
    };
    expect(referencedSecretNames(def)).toEqual(['ALPHA', 'ZED']);
    expect(referencedSecretNames(base)).toEqual([]);
  });
});

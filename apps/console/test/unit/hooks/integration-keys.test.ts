import { describe, expect, it } from 'vitest';
import { queryKeys } from '../../../src/hooks/query-keys.js';

describe('integration read keys (REQ-494)', () => {
  it('REQ-494: the builder and the Integrations pages share one key layout, operations under their integration', () => {
    expect(queryKeys.integrations()).toEqual(['integrations']);
    expect(queryKeys.integration('stripe')).toEqual(['integrations', 'stripe']);
    const op = queryKeys.integrationOperation('stripe', 'createRefund', 3);
    // Invalidating the integration (a re-import) reaches its pinned operations too.
    expect(op.slice(0, 2)).toEqual(queryKeys.integration('stripe'));
    expect(op).toEqual(['integrations', 'stripe', 'operations', 'createRefund', 3]);
  });
});

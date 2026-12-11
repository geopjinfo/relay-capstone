import { exchange } from '@relay/clients';
import type * as Clients from '@relay/clients';
import { describe, expect, it, vi } from 'vitest';
import { createSlackResponder } from '../../src/wiring/approval-channels.js';
import { CONNECTION_CHECK_MAX_BYTES } from '../../src/wiring/connections.js';

// The responder only reads the status, so the cap is visible only in what it asks exchange for.
vi.mock('@relay/clients', async (importOriginal) => ({
  ...(await importOriginal<typeof Clients>()),
  exchange: vi.fn(() => Promise.resolve({ status: 200 })),
}));

describe('Slack responder (REQ-461)', () => {
  it('REQ-790: a Slack reply is read under the connection check cap, CONNECTION_CHECK_MAX_BYTES', async () => {
    await createSlackResponder(undefined)('https://hooks.slack.com/actions/T/1/x', {
      kind: 'private',
      text: 'Approved',
    });
    expect(vi.mocked(exchange)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(exchange).mock.calls[0]?.[1]).toMatchObject({
      maxResponseBytes: CONNECTION_CHECK_MAX_BYTES,
    });
  });
});

import { readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-440: endpoints from before kinds existed read standard, and unknown kinds are refused', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({
      databaseUrl: old.url,
      count: files.findIndex((f) => f.endsWith('_webhook_kinds.sql')),
    });
    await old.pool.query(
      `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
       VALUES ('ws_default', '0123456789abcdef', '\\x00');
       INSERT INTO webhook_endpoints (id, workspace_id, url, event_types, secret_ciphertext)
       VALUES ('whk_${'a'.repeat(24)}', 'ws_default', 'https://example.com/hook', '{run.failed}', '\\x00')`,
    );
    await migrate({ databaseUrl: old.url });
    expect((await old.pool.query('SELECT kind FROM webhook_endpoints')).rows).toEqual([
      { kind: 'standard' },
    ]);
    await expect(old.pool.query(`UPDATE webhook_endpoints SET kind = 'email'`)).rejects.toThrow(
      /check constraint/,
    );
  } finally {
    await old.drop();
  }
});

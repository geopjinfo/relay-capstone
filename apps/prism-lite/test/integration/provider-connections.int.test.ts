import { randomUUID } from 'node:crypto';
import { createLocalSecretCipher } from '@relay/clients';
import { expect, it, vi } from 'vitest';
import { createPrismDb } from '../support/prism-db.js';
import { createConnectionRepository } from '../../src/repositories/connection-repository.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { hashKey, RELAY_KEY_POLICY } from '../../src/domain/keys.js';

it('REQ-411: Prism 0010 persists sealed credentials and resolves only within the virtual key workspace', async () => {
  const db = await createPrismDb();
  try {
    const workspace = randomUUID();
    const apiKey = randomUUID();
    const origin = { provider: 'example', baseUrl: 'https://models.example.com/v1' };
    const repo = createConnectionRepository(db.pool);
    const deps = {
      repo,
      cipher: createLocalSecretCipher(Buffer.alloc(32, 9)),
      allowlist: [{ ...origin, prices: { chat: { inputPerMillion: 1, outputPerMillion: 2 } } }],
      probe: vi.fn().mockResolvedValue(true),
      complete: vi.fn(),
      newId: randomUUID,
    };
    const first = createProviderConnections(deps);
    const connection = await first.register(workspace, { ...origin, models: ['chat'], apiKey });
    const id = connection?.id ?? '';
    const restored = createProviderConnections(deps);
    expect(connection).toMatchObject({ enabled: false });
    expect(await restored.list(workspace)).toEqual([connection]);
    expect(await restored.list(randomUUID())).toEqual([]);
    expect(await restored.test(workspace, id)).toEqual({ ok: true });
    expect(deps.probe).toHaveBeenCalledWith(origin.baseUrl, apiKey, ['chat']);
    const data = await db.pool.query<{ ciphertext: Buffer }>(
      'SELECT ciphertext FROM prism.provider_credentials WHERE workspace_id = $1',
      [workspace],
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]?.ciphertext.includes(Buffer.from(apiKey))).toBe(false);
    expect(await restored.setEnabled(randomUUID(), id, true)).toBeUndefined();
    await restored.setEnabled(workspace, id, true);
    const raw = randomUUID();
    const selector = `${id}/chat`;
    await db.seedKey(raw, { workspaceId: workspace, allowedModels: [selector] });
    const keys = createKeyRepository(db.pool);
    const key = await keys.findByHash(hashKey(raw));
    expect(key).toMatchObject({
      workspaceId: workspace,
      allowedModels: [selector],
      policy: RELAY_KEY_POLICY,
    });
    expect(await restored.resolve(key?.workspaceId ?? '', selector)).toBeDefined();
    expect(await restored.resolve(randomUUID(), selector)).toBeUndefined();
    expect(await restored.setEnabled(workspace, id, false)).toEqual(connection);
    expect(await restored.resolve(workspace, selector)).toBeUndefined();
  } finally {
    await db.drop();
  }
}, 60_000);

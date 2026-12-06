import { describe, expect, it } from 'vitest';
import { createLocalSecretCipher } from '@relay/clients';
import type { UnitOfWork } from '@relay/db';
import {
  createConnectionConsentService,
  type ConsentRepositories,
} from '../../../src/services/connection-consent-service.js';

const untouched: UnitOfWork<ConsentRepositories> = {
  transaction: () => Promise.reject(new Error('no transaction should open')),
};

const service = (publicUrl: string | null) =>
  createConnectionConsentService({
    uow: untouched,
    cipher: createLocalSecretCipher(Buffer.alloc(32, 1)),
    workspaceId: 'ws_default',
    publicUrl,
    exchange: () => Promise.reject(new Error('no exchange should run')),
  });

describe('connection consent without a public URL (REQ-466 part two)', () => {
  it('REQ-466: start refuses with consent_unavailable before reading anything', async () => {
    await expect(service(null).start('MAIL')).resolves.toMatchObject({
      ok: false,
      error: { code: 'consent_unavailable' },
    });
  });

  it('REQ-466: a callback with no flow cookie is refused before anything is read or sent', async () => {
    const source = {
      actorType: 'user' as const,
      actorId: 'u1',
      channel: 'console' as const,
      requestId: null,
      traceId: null,
    };
    await expect(
      service('https://relay.test').finish({ code: 'c', state: 's' }, null, 'u1', source),
    ).resolves.toMatchObject({ ok: false, reason: 'consent_state_mismatch' });
  });
});

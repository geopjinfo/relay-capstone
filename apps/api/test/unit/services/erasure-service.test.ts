import type { AuditRepository, PurgeRepository } from '@relay/db';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { CLI_SOURCE } from '../../../src/lib/audit-source.js';
import { createErasureService } from '../../../src/services/erasure-service.js';

describe('subject erasure', () => {
  it.each([
    { finished: [], live: 1 },
    { finished: ['run_recovery'], live: 0 },
  ])(
    'REQ-581: reports a recovery child committed between the scan and delete (%j)',
    async (afterDelete) => {
      const findBySubject = vi
        .fn<PurgeRepository['findBySubject']>()
        .mockResolvedValueOnce({ finished: ['run_source'], live: 0 })
        .mockResolvedValueOnce(afterDelete);
      const eraseRuns = vi.fn<PurgeRepository['eraseRuns']>().mockResolvedValue(['run_source']);
      const service = createErasureService({
        purgeUow: {
          transaction: (fn) => fn({ purge: { findBySubject, eraseRuns, runStatus: vi.fn() } }),
        },
        apiUow: {
          transaction: (fn) => fn({ audit: { append: vi.fn<AuditRepository['append']>() } }),
        },
        workspaceId: 'ws_default',
        batch: 10,
      });

      expect(
        await service.eraseSubject('private@example.com', pino({ level: 'silent' }), CLI_SOURCE),
      ).toEqual({
        ok: true,
        value: {
          erased: 1,
          held: 0,
          live: afterDelete.live,
          more: afterDelete.finished.length > 0,
        },
      });
      expect(eraseRuns).toHaveBeenCalledWith(['run_source']);
      expect(findBySubject.mock.invocationCallOrder[1]).toBeGreaterThan(
        eraseRuns.mock.invocationCallOrder[0] ?? 0,
      );
    },
  );
});

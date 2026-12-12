import { pino } from 'pino';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { AuditRepository, UnitOfWork } from '@relay/db';
import { createProviderConnectionAudit } from '../../../src/services/provider-connection-audit.js';

const CONNECTION = '0b7c2f7e-7d8e-4d0a-9a51-3f1e8f4b2c11';
const LogLine = z.record(z.string(), z.unknown());

function harness() {
  const lines: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'trace' },
    { write: (line: string) => void lines.push(LogLine.parse(JSON.parse(line))) },
  );
  const uow: UnitOfWork<{ readonly audit: AuditRepository }> = {
    transaction: () => Promise.reject(new Error('outcomeUnknown never writes a row')),
  };
  return { audit: createProviderConnectionAudit({ uow, logger }), lines };
}

describe('provider connection audit', () => {
  it('REQ-424: a lost answer to a register or toggle logs a change to reconcile (#1345)', () => {
    const h = harness();
    h.audit.outcomeUnknown('register', null, 'upstream_timeout');
    h.audit.outcomeUnknown('setEnabled', CONNECTION, 'unexpected_shape');
    expect(h.lines.map((l) => [l.msg, l.level, l.operation])).toEqual([
      ['ai connection change outcome unknown', 50, 'register'],
      ['ai connection change outcome unknown', 50, 'setEnabled'],
    ]);
  });

  it('REQ-424: a lost answer to a connection test logs its own line, with nothing to reconcile (#1345)', () => {
    const h = harness();
    h.audit.outcomeUnknown('test', CONNECTION, 'upstream_network');
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatchObject({
      level: 40,
      msg: 'ai connection test outcome unknown',
      connection_id: CONNECTION,
      reason: 'upstream_network',
    });
    expect(JSON.stringify(h.lines)).not.toContain('change outcome unknown');
  });
});

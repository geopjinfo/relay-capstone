import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { AuditRepository, NewAuditEvent, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { GatewayAdmin, GatewayAnswer } from '../../../src/adapters/gateway-admin-client.js';
import { createAiCaptureService } from '../../../src/services/ai-capture-service.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const ID = '0b9e4a52-1c3f-4d6e-9a2b-3c4d5e6f7a8b';
const OFF = { enabled: false, retention_days: 7, updated_at: '2026-12-05T10:00:00.000000Z' };
const ON = { enabled: true, retention_days: 7, updated_at: '2026-12-05T11:00:00.000000Z' };
const CONTENT = {
  request_id: ID,
  created_at: '2026-12-05T09:00:00.000001Z',
  messages: [{ role: 'user', content: 'refund order 42 for jane@example.com' }],
  answer: 'Refund queued.',
};

function harness(
  opts: {
    auditFails?: boolean;
    undo?: GatewayAnswer;
    /** What the first PUT answers; the change itself by default. */
    put?: GatewayAnswer;
    /** What a read of the setting answers. */
    view?: GatewayAnswer;
  } = {},
) {
  const asked: string[] = [];
  const puts: Readonly<Record<string, unknown>>[] = [];
  const rows: NewAuditEvent[] = [];
  const lines: string[] = [];
  const gateway: GatewayAdmin = {
    connection: () => Promise.reject(new Error('not called')),
    listRequests: () => Promise.reject(new Error('not called')),
    route: () => Promise.reject(new Error('not called')),
    mintRunKey: () => Promise.reject(new Error('not called')),
    gatewayKey: () => Promise.reject(new Error('not called')),
    getCapture: () => Promise.resolve(opts.view ?? { kind: 'ok', body: OFF }),
    setCapture(change) {
      puts.push(change);
      // The first put is the caller's change; a second one is the service putting it back.
      if (puts.length > 1) return Promise.resolve(opts.undo ?? { kind: 'ok', body: {} });
      return Promise.resolve(opts.put ?? { kind: 'ok', body: { before: OFF, after: ON } });
    },
    getContent: (id) => {
      asked.push(id);
      return Promise.resolve(
        id === ID
          ? { kind: 'ok', body: CONTENT }
          : { kind: 'missing', message: 'no stored content' },
      );
    },
  };
  const audit: AuditRepository = {
    append(e) {
      if (opts.auditFails === true) return Promise.reject(new Error('audit insert refused'));
      rows.push(e);
      return Promise.resolve();
    },
  };
  const uow: UnitOfWork<{ audit: AuditRepository }> = { transaction: (fn) => fn({ audit }) };
  const logger = pino(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );
  return { puts, rows, lines, asked, service: createAiCaptureService({ gateway, uow, logger }) };
}

describe('AI capture service (REQ-424)', () => {
  it('REQ-424: a capture change is passed on and audited with its before and after', async () => {
    const h = harness();
    const res = await h.service.set({ enabled: true }, SOURCE);
    expect(res).toEqual({ ok: true, value: { before: OFF, after: ON } });
    expect(h.puts).toEqual([{ enabled: true }]);
    expect(h.rows).toEqual([
      {
        ...SOURCE,
        area: 'platform',
        action: 'ai_capture_changed',
        targetType: 'ai_capture',
        targetId: 'default',
        outcome: 'success',
        summary: {
          before: { enabled: false, retention_days: 7 },
          after: { enabled: true, retention_days: 7 },
        },
      },
    ]);
  });

  it('REQ-424: a change whose audit row fails is put back and answered 500', async () => {
    const h = harness({ auditFails: true });
    const res = await h.service.set({ enabled: true }, SOURCE);
    expect(res).toEqual({
      ok: false,
      error: { code: 'internal_error', message: 'Internal error' },
    });
    expect(h.puts).toEqual([{ enabled: true }, { enabled: false, retention_days: 7 }]);
    const logged = h.lines.join('');
    expect(logged).toContain('ai audit row not written');
    expect(logged).toContain('ai capture change undone');
  });

  it('REQ-424: a put-back the gateway refuses is logged as an unaudited change', async () => {
    const h = harness({ auditFails: true, undo: { kind: 'unavailable', reason: 'status_500' } });
    const res = await h.service.set({ retention_days: 30 }, SOURCE);
    expect(res.ok).toBe(false);
    const logged = h.lines.join('');
    expect(logged).toContain('ai capture change unaudited');
    expect(logged).toContain('"reason":"status_500"');
  });

  it('REQ-424: a content read is audited without the text, and refused when the row fails', async () => {
    const h = harness();
    expect(await h.service.content(ID, SOURCE)).toEqual({ ok: true, value: CONTENT });
    expect(h.rows).toEqual([
      {
        ...SOURCE,
        area: 'platform',
        action: 'ai_content_read',
        targetType: 'ai_request',
        targetId: ID,
        outcome: 'success',
        summary: { messages: 1, answered: true },
      },
    ]);
    expect(JSON.stringify(h.rows)).not.toContain('jane@example.com');

    const broken = harness({ auditFails: true });
    const res = await broken.service.content(ID, SOURCE);
    expect(res).toEqual({
      ok: false,
      error: { code: 'internal_error', message: 'Internal error' },
    });
    expect(JSON.stringify(res)).not.toContain('Refund queued');
  });

  it('REQ-424: a call with no stored text is not_found and writes no row', async () => {
    const h = harness();
    const res = await h.service.content('f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f', SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(h.rows).toEqual([]);
  });
  it('REQ-424: a change whose answer was lost but which the gateway now holds is still recorded', async () => {
    const lost: GatewayAnswer = { kind: 'unavailable', reason: 'upstream_timeout' };
    const h = harness({ put: lost, view: { kind: 'ok', body: ON } });
    const res = await h.service.set({ enabled: true }, SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    expect(h.rows).toEqual([
      expect.objectContaining({
        action: 'ai_capture_changed',
        summary: {
          before: null,
          after: { enabled: true, retention_days: 7 },
          answer_lost: true,
        },
      }),
    ]);

    // Not applied: nothing to record.
    const notApplied = harness({ put: lost, view: { kind: 'ok', body: OFF } });
    await notApplied.service.set({ enabled: true }, SOURCE);
    expect(notApplied.rows).toEqual([]);

    // Can't tell: said loudly.
    const blind = harness({ put: lost, view: { kind: 'unavailable', reason: 'status_502' } });
    await blind.service.set({ enabled: true }, SOURCE);
    expect(blind.rows).toEqual([]);
    expect(blind.lines.join('')).toContain('ai capture change outcome unknown');

    // A refusal changed nothing, so the gateway isn't read back.
    const refused = harness({
      put: { kind: 'refused', message: 'bad' },
      view: { kind: 'ok', body: ON },
    });
    expect(await refused.service.set({ enabled: true }, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request', message: 'bad' },
    });
    expect(refused.rows).toEqual([]);
  });

  it('REQ-424: an uppercase copy of a call id is asked for and recorded in its minted lowercase form', async () => {
    const h = harness();
    expect((await h.service.content(ID.toUpperCase(), SOURCE)).ok).toBe(true);
    expect(h.asked).toEqual([ID]);
    expect(h.rows[0]?.targetId).toBe(ID);
  });
});

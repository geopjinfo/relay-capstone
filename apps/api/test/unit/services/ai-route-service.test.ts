import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRepository, NewAuditEvent, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { GatewayAdmin, RouteAnswer } from '../../../src/adapters/gateway-admin-client.js';
import { createAiRouteService } from '../../../src/services/ai-route-service.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const WS = 'ws_default';
const CONNECTION = randomUUID();
const step = { connectionId: CONNECTION, model: 'vendor/chat', timeoutMs: 20_000, fallback: true };
const version = (n: number, retired = false) => ({
  alias: 'smart',
  version: n,
  steps: retired ? [] : [step],
  retired,
  createdAt: '2026-12-07T23:00:00.000000Z',
});
const SAVED = {
  route: version(2),
  previousVersion: 1,
  changes: [{ kind: 'changed', index: 0, from: { ...step, timeoutMs: 10_000 }, to: step }],
};

function harness(answer: RouteAnswer, auditFails = false) {
  const rows: NewAuditEvent[] = [];
  const lines: string[] = [];
  const route = vi.fn<GatewayAdmin['route']>().mockResolvedValue(answer);
  const audit: AuditRepository = {
    append(e) {
      if (auditFails) return Promise.reject(new Error('audit insert refused'));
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
  const scopes: string[] = [];
  const service = createAiRouteService({
    gateway: { route },
    uow: (workspaceId) => {
      scopes.push(workspaceId);
      return uow;
    },
    logger,
  });
  return { service, route, rows, lines, scopes };
}

describe('ai route service (REQ-415 part three)', () => {
  it('REQ-415: a save goes to the gateway for the session workspace and leaves one ai_route_changed audit row with its diff kinds', async () => {
    const h = harness({ kind: 'ok', body: SAVED });
    const input = { steps: [step], expectedVersion: 1 };
    const res = await h.service.save(WS, 'smart', input, SOURCE);
    expect(res.ok).toBe(true);
    expect(h.route).toHaveBeenCalledWith(WS, { operation: 'save', alias: 'smart', input });
    expect(h.rows).toEqual([
      expect.objectContaining({
        area: 'platform',
        action: 'ai_route_changed',
        targetType: 'ai_route',
        targetId: 'smart',
        summary: {
          route: 'smart',
          version: 2,
          previous_version: 1,
          retired: false,
          steps: 1,
          requires: null,
          changes: { changed: 1 },
        },
      }),
    ]);
    // The row is written in the route's own workspace, so two workspaces' routes stay apart.
    expect(h.scopes).toEqual([WS]);
  });

  it('REQ-415: retiring is audited as a change to a retired version', async () => {
    const h = harness({
      kind: 'ok',
      body: { route: version(3, true), previousVersion: 2, changes: [] },
    });
    const res = await h.service.retire(WS, 'smart', { expectedVersion: 2 }, SOURCE);
    expect(res.ok).toBe(true);
    expect(h.route).toHaveBeenCalledWith(WS, {
      operation: 'retire',
      alias: 'smart',
      input: { expectedVersion: 2 },
    });
    expect(h.rows[0]?.summary).toMatchObject({ version: 3, retired: true, steps: 0 });
  });

  it('REQ-415: gateway refusals become the documented api errors, with no audit row', async () => {
    const cases: [RouteAnswer, string, number?][] = [
      [{ kind: 'invalid_step', index: 1, reason: 'no_structured_output' }, 'invalid_route_step'],
      [{ kind: 'conflict', latestVersion: 4 }, 'route_version_conflict'],
      [{ kind: 'route_limit' }, 'route_limit_reached'],
      [{ kind: 'version_limit' }, 'route_version_limit_reached'],
      [{ kind: 'not_found' }, 'not_found'],
      [{ kind: 'refused' }, 'invalid_request'],
      [{ kind: 'unavailable', reason: 'unreachable' }, 'internal_error'],
    ];
    for (const [answer, code] of cases) {
      const h = harness(answer);
      const res = await h.service.save(WS, 'smart', { steps: [step] }, SOURCE);
      expect(res.ok ? undefined : res.error.code, answer.kind).toBe(code);
      expect(h.rows).toHaveLength(0);
    }
    const step2 = await harness({
      kind: 'invalid_step',
      index: 1,
      reason: 'no_structured_output',
    }).service.save(WS, 'smart', { steps: [step] }, SOURCE);
    expect(step2.ok ? undefined : step2.error.details).toEqual([
      expect.objectContaining({ code: 'no_structured_output', path: 'steps.1' }),
    ]);
    const conflict = await harness({ kind: 'conflict', latestVersion: 4 }).service.save(
      WS,
      'smart',
      { steps: [step] },
      SOURCE,
    );
    expect(conflict.ok ? undefined : conflict.error.details).toEqual([
      { code: 'latest_version', path: 'expectedVersion', message: '4' },
    ]);
  });

  it("REQ-420: the audit row names the saved version's data requirements", async () => {
    const requires = { region: 'eu', zeroRetention: true } as const;
    const h = harness({ kind: 'ok', body: { ...SAVED, route: { ...version(2), requires } } });
    const res = await h.service.save(WS, 'smart', { steps: [step], requires }, SOURCE);
    expect(res.ok).toBe(true);
    expect(h.rows[0]?.summary).toMatchObject({ version: 2, requires });
  });

  it("REQ-420: a step refused for the route's data requirements is an invalid_route_step that says so", async () => {
    const res = await harness({
      kind: 'invalid_step',
      index: 0,
      reason: 'data_controls',
    }).service.save(WS, 'smart', { steps: [step], requires: { region: 'eu' } }, SOURCE);
    expect(res.ok ? undefined : res.error.code).toBe('invalid_route_step');
    expect(res.ok ? undefined : res.error.details).toEqual([
      {
        code: 'data_controls',
        path: 'steps.0',
        message: "Step 1 names a connection that doesn't meet the route's data requirements",
      },
    ]);
  });

  it('REQ-415: an answer of the wrong shape is never passed on, and a lost change answer or audit row is logged', async () => {
    const odd = harness({ kind: 'ok', body: [{ alias: 'smart' }] });
    const listed = await odd.service.list(WS);
    expect(listed.ok ? undefined : listed.error.code).toBe('internal_error');

    const lost = harness({ kind: 'unavailable', reason: 'unreachable' });
    await lost.service.save(WS, 'smart', { steps: [step] }, SOURCE);
    expect(lost.lines.join('')).toContain('ai route change outcome unknown');
    expect(lost.lines.join('')).toContain(`"workspace_id":"${WS}"`);

    // An answer about another route is never passed on, nor audited.
    const other = harness({
      kind: 'ok',
      body: { ...SAVED, route: { ...SAVED.route, alias: 'other' } },
    });
    const wrong = await other.service.save(WS, 'smart', { steps: [step] }, SOURCE);
    expect(wrong.ok ? undefined : wrong.error.code).toBe('internal_error');
    expect(other.rows).toHaveLength(0);
    const elsewhere = harness({ kind: 'ok', body: { alias: 'other', versions: [] } });
    const read = await elsewhere.service.history(WS, 'smart');
    expect(read.ok ? undefined : read.error.code).toBe('internal_error');
    const mixed = harness({
      kind: 'ok',
      body: { alias: 'smart', versions: [{ ...version(1), alias: 'other' }] },
    });
    const mixedRead = await mixed.service.history(WS, 'smart');
    expect(mixedRead.ok ? undefined : mixedRead.error.code).toBe('internal_error');

    const unaudited = harness({ kind: 'ok', body: SAVED }, true);
    const res = await unaudited.service.save(WS, 'smart', { steps: [step] }, SOURCE);
    expect(res.ok ? undefined : res.error.code).toBe('internal_error');
    expect(unaudited.lines.join('')).toContain('ai route change unaudited');
  });
});

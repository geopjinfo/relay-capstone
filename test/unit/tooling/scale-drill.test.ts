import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  activeComposeFiles,
  collectResponse,
  composeFlags,
  killExpectation,
  ledgerHash,
  remainingMs,
  scaleSchedule,
  withOverride,
} from '../../../scripts/scale-drill-plan.mjs';

const effect = (key: string, to: string) => ({
  action: 'email.send',
  idempotency_key: key,
  payload: { to, fields: { subject: 'Expense', message: 'Approved' } },
  replayed: false,
  status: 200,
});

describe('scale-determinism drill', () => {
  it('REQ-641: hashes committed effects independently of arrival order, run IDs, and replays', () => {
    const first = [
      { ...effect('run_a:2', 'a@example.com'), seq: 1, ts: '09:00' },
      { ...effect('run_b:2', 'b@example.com'), seq: 2, ts: '09:01' },
    ];
    const second = [
      { ...effect('run_d:2', 'b@example.com'), seq: 1, ts: '10:00' },
      {
        ...effect('run_c:2', 'a@example.com'),
        payload: { fields: { message: 'Approved', subject: 'Expense' }, to: 'a@example.com' },
        seq: 2,
        ts: '10:01',
      },
      { ...effect('run_d:2', 'b@example.com'), replayed: true },
      { ...effect('run_c:2', 'a@example.com'), status: 503 },
    ];
    const hash = ledgerHash(first, ['run_a', 'run_b']);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ledgerHash(second, ['run_c', 'run_d'])).toBe(hash);
  });

  it('REQ-641: detects changes to the effect and its logical idempotency key', () => {
    const original = effect('run_a:2', 'a@example.com');
    const hash = ledgerHash([original], ['run_a']);
    expect(ledgerHash([effect('run_a:3', 'a@example.com')], ['run_a'])).not.toBe(hash);
    expect(ledgerHash([effect('run_a:2', 'b@example.com')], ['run_a'])).not.toBe(hash);
    expect(ledgerHash([{ ...original, action: 'chat.message' }], ['run_a'])).not.toBe(hash);
    expect(ledgerHash([{ ...original, status: 201 }], ['run_a'])).not.toBe(hash);
    expect(ledgerHash([], ['run_a'])).not.toBe(hash);
  });

  it('REQ-641: rejects unknown, missing, or repeated keys on executed effects', () => {
    const original = effect('run_a:2', 'a@example.com');
    expect(() => ledgerHash([original], ['run_b'])).toThrow(/idempotency key/);
    expect(() => ledgerHash([{ ...original, idempotency_key: null }], ['run_a'])).toThrow(
      /idempotency key/,
    );
    expect(() => ledgerHash([original, original], ['run_a'])).toThrow(/duplicate/);
  });

  it('REQ-641: derives reproducible kill and drain targets and leaves work for ten workers', () => {
    const schedule = scaleSchedule(641, 24);
    expect(scaleSchedule(641, 24)).toEqual(schedule);
    expect(scaleSchedule(642, 24)).not.toEqual(schedule);
    for (const seed of [0, 1, 641, 642, 0xffffffff]) {
      const { killRuns, killIndex, drainIndex } = scaleSchedule(seed, 24);
      expect(killIndex).toBeGreaterThanOrEqual(0);
      expect(killIndex).toBeLessThan(3);
      expect(drainIndex).toBeGreaterThanOrEqual(0);
      expect(drainIndex).toBeLessThan(10);
      expect(killRuns).toBeGreaterThanOrEqual(3);
      expect(24 - killRuns).toBeGreaterThanOrEqual(10);
    }
  });
});

describe('scale-determinism drill kill expectation', () => {
  const row = (run_id: string, state: string, lease_owner: string | null) => ({
    run_id,
    state,
    lease_owner,
  });

  it('REQ-641: expects a reclaim for every run the killed worker still leased', () => {
    const rows = [
      row('run_a', 'leased', 'abc123:1'),
      row('run_b', 'leased', 'other:1'),
      row('run_c', 'ready', null),
      row('run_d', 'leased', 'abc123:2'),
    ];
    expect(killExpectation(rows, 'abc123')).toEqual({
      missedInjection: false,
      reclaimed: ['run_a', 'run_d'],
    });
  });

  it('REQ-641: reports a missed injection when the victim held no lease', () => {
    const rows = [row('run_a', 'leased', 'abc1234:1'), row('run_b', 'ready', 'abc123:1')];
    expect(killExpectation(rows, 'abc123')).toEqual({ missedInjection: true, reclaimed: [] });
  });
});

describe('scale-determinism drill poll bound', () => {
  it('REQ-641: bounds a poll by the time left, capped at the per-call limit', () => {
    expect(remainingMs(10_000, 4_000, 180_000)).toBe(6_000);
    expect(remainingMs(1_000_000, 4_000, 180_000)).toBe(180_000);
  });

  it('REQ-641: reports no time left at or past the deadline', () => {
    expect(remainingMs(4_000, 4_000, 180_000)).toBe(0);
    expect(remainingMs(4_000, 9_000, 180_000)).toBe(0);
  });
});

describe('scale-determinism drill compose files', () => {
  const none = () => false;

  it('REQ-641: defaults to compose.yaml and adds the override only when present', () => {
    expect(activeComposeFiles({}, none)).toEqual(['compose.yaml']);
    expect(activeComposeFiles({}, (file: string) => file === 'compose.override.yaml')).toEqual([
      'compose.yaml',
      'compose.override.yaml',
    ]);
  });

  it('REQ-641: honours COMPOSE_FILE and COMPOSE_PATH_SEPARATOR', () => {
    expect(activeComposeFiles({ COMPOSE_FILE: 'a.yaml:b.yaml' }, none)).toEqual([
      'a.yaml',
      'b.yaml',
    ]);
    expect(
      activeComposeFiles({ COMPOSE_FILE: 'a.yaml;b.yaml', COMPOSE_PATH_SEPARATOR: ';' }, none),
    ).toEqual(['a.yaml', 'b.yaml']);
  });

  it('REQ-641: appends the drain override last and turns the list into -f flags', () => {
    const files = withOverride(['compose.yaml', 'compose.override.yaml'], '/tmp/x/compose.yaml');
    expect(files).toEqual(['compose.yaml', 'compose.override.yaml', '/tmp/x/compose.yaml']);
    expect(composeFlags(files)).toEqual([
      '-f',
      'compose.yaml',
      '-f',
      'compose.override.yaml',
      '-f',
      '/tmp/x/compose.yaml',
    ]);
  });
});

const fakeResponse = (statusCode = 200) =>
  Object.assign(new EventEmitter(), {
    statusCode,
    complete: true,
    setEncoding: () => undefined,
  });

describe('scale-determinism drill responses', () => {
  it('REQ-641: resolves the status and body once the response ends', async () => {
    const res = fakeResponse(201);
    const done = collectResponse(res);
    res.emit('data', '{"a"');
    res.emit('data', ':1}');
    res.emit('end');
    res.emit('close');
    await expect(done).resolves.toEqual({ status: 201, text: '{"a":1}' });
  });

  it('REQ-641: rejects when the response errors mid-body', async () => {
    const res = fakeResponse();
    const done = collectResponse(res);
    res.emit('data', '{');
    res.emit('error', new Error('socket hang up'));
    await expect(done).rejects.toThrow(/socket hang up/);
  });

  it('REQ-641: rejects when the response closes before end', async () => {
    const res = fakeResponse();
    const done = collectResponse(res);
    res.emit('data', '{');
    res.emit('close');
    await expect(done).rejects.toThrow(/closed before/);
  });

  it('REQ-641: rejects an ended response that was not complete', async () => {
    const res = Object.assign(fakeResponse(), { complete: false });
    const done = collectResponse(res);
    res.emit('end');
    await expect(done).rejects.toThrow(/incomplete/);
  });
});

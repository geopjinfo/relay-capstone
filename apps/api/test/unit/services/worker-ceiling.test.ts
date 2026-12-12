import { recoveryCeilingFeature } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { createOpsController } from '../../../src/controllers/ops-controller.js';
import {
  workerFeaturesRead,
  cachedFor,
  effectiveStepCeiling,
  lowestWorkerCeiling,
  parseCeilingFeature,
} from '../../../src/services/worker-ceiling-service.js';

describe('worker step ceiling (REQ-373)', () => {
  it('REQ-373: parses the ceiling a worker advertises and nothing else', () => {
    expect(parseCeilingFeature(recoveryCeilingFeature(250))).toBe(250);
    expect(parseCeilingFeature('failed_run_recovery')).toBeNull();
    expect(parseCeilingFeature('failed_run_recovery_ceiling:')).toBeNull();
    expect(parseCeilingFeature('failed_run_recovery_ceiling:12x')).toBeNull();
    expect(parseCeilingFeature('failed_run_recovery_ceiling:0')).toBeNull();
    expect(parseCeilingFeature('failed_run_recovery_ceiling:-5')).toBeNull();
    expect(parseCeilingFeature('x_failed_run_recovery_ceiling:5')).toBeNull();
  });

  it('REQ-373: takes the lowest ceiling over live workers, skipping those that advertise none', () => {
    expect(lowestWorkerCeiling([])).toBeNull();
    expect(lowestWorkerCeiling([null, ['a_feature']])).toBeNull();
    expect(
      lowestWorkerCeiling([
        [recoveryCeilingFeature(500)],
        null,
        ['x', recoveryCeilingFeature(120)],
        [recoveryCeilingFeature(300)],
      ]),
    ).toBe(120);
  });

  it('REQ-373: the effective ceiling is the lower of the api and the lowest worker', () => {
    expect(effectiveStepCeiling(1000, null)).toBe(1000);
    expect(effectiveStepCeiling(1000, 200)).toBe(200);
    expect(effectiveStepCeiling(100, 200)).toBe(100);
  });

  it('REQ-373: production /ops/flags serves the effective ceiling, graded stays unchanged', async () => {
    const readiness = { check: () => Promise.reject(new Error('unused')) };
    const production = createOpsController(
      readiness,
      { profile: 'production', flags: [] },
      1000,
      () => Promise.resolve([[recoveryCeilingFeature(400)], [recoveryCeilingFeature(250)]]),
    );
    expect((await production.flags()).body).toMatchObject({ step_ceiling: 250 });
    const graded = createOpsController(readiness, { profile: 'graded', flags: [] }, 1000, () =>
      Promise.reject(new Error('graded never reads workers')),
    );
    expect((await graded.flags()).body).not.toHaveProperty('step_ceiling');
  });

  it('REQ-373: the worker read is reused for 30 s and shared while in flight', async () => {
    let t = 0;
    let reads = 0;
    const read = cachedFor(
      30_000,
      () => {
        reads += 1;
        return Promise.resolve(reads);
      },
      () => t,
    );
    expect(await Promise.all([read(), read()])).toEqual([1, 1]);
    t = 29_999;
    expect(await read()).toBe(1);
    t = 30_000;
    expect(await read()).toBe(2);
  });

  it('REQ-373: a failed presence read logs and reports no workers, so flags still answer', async () => {
    const warned: unknown[] = [];
    const read = workerFeaturesRead(
      { transaction: () => Promise.reject(new Error('db down')) },
      60,
      { warn: (obj: unknown) => warned.push(obj) },
    );
    expect(await read()).toEqual([]);
    expect(warned).toHaveLength(1);
  });

  it('REQ-373: a failed read is not cached, so the next call reads again', async () => {
    let calls = 0;
    const read = cachedFor(30_000, () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('blip')) : Promise.resolve(calls);
    });
    await expect(read()).rejects.toThrow('blip');
    expect(await read()).toBe(2);
    expect(await read()).toBe(2);
  });
});

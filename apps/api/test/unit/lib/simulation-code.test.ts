import type { CodeRunner, CodeRunRequest } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  SIMULATION_CODE_RUNS,
  SIMULATION_EPOCH_MS,
  cappedCodeRunner,
} from '../../../src/lib/simulation-code.js';
import { MAX_CODE_CHECKS } from '../../../src/services/workflow-service.js';

const request: CodeRunRequest = {
  source: 'return 1',
  language: 'javascript',
  input: {},
  seed: null,
};

describe('simulation code steps', () => {
  it('REQ-497: a simulation seeds code steps from one fixed epoch, not the wall clock', () => {
    expect(SIMULATION_EPOCH_MS).toBe(Date.UTC(2000, 0, 1));
  });

  it('REQ-497: a simulation runs at most as many code steps as publish compiles, then each fails', async () => {
    expect(SIMULATION_CODE_RUNS).toBe(MAX_CODE_CHECKS);
    let started = 0;
    const inner: CodeRunner = {
      run: () => {
        started += 1;
        return Promise.resolve({ ok: true, output: started });
      },
    };
    const runner = cappedCodeRunner(inner, 3);
    const outcomes = [];
    for (let i = 0; i < 5; i += 1) outcomes.push(await runner.run(request));
    expect(started).toBe(3);
    expect(outcomes.slice(0, 3).every((o) => o.ok)).toBe(true);
    expect(outcomes.slice(3)).toEqual([
      {
        ok: false,
        reason: 'simulation_code_cap',
        message: 'a simulation runs at most 3 code steps',
        stack: null,
      },
      {
        ok: false,
        reason: 'simulation_code_cap',
        message: 'a simulation runs at most 3 code steps',
        stack: null,
      },
    ]);
  });
});

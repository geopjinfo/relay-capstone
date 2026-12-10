import { describe, expect, it } from 'vitest';
import { singleModeOrgsRefusal } from '../../../src/tenancy/single-mode-orgs.js';

const orgs = (n: number) => {
  let asked = 0;
  return {
    repo: {
      orgCount: () => {
        asked += 1;
        return Promise.resolve(n);
      },
    },
    asked: () => asked,
  };
};

describe('single mode org check (REQ-783)', () => {
  it('REQ-783: single mode refuses to start once a second org exists and names the fix', async () => {
    const reason = await singleModeOrgsRefusal('single', orgs(2).repo);
    expect(reason).toMatch(/RELAY_TENANCY is single but the database holds 2 orgs/);
    expect(reason).toContain('RELAY_TENANCY=multi');
    expect(reason).toContain('RUNBOOK "Switch a single install to multi mode"');
  });

  it('REQ-783: single mode with one org starts, and multi mode never counts', async () => {
    expect(await singleModeOrgsRefusal('single', orgs(1).repo)).toBeNull();
    const many = orgs(5);
    expect(await singleModeOrgsRefusal('multi', many.repo)).toBeNull();
    expect(many.asked()).toBe(0);
  });
});

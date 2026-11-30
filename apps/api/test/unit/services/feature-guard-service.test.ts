import type { ResolvedFlag } from '@relay/contract';
import type { LackingWorker } from '@relay/db';
import { PRESENCE_FRESH_SECONDS } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { describeRefusals, featureRefusals } from '../../../src/services/feature-guard-service.js';

const flag = (value: boolean): ResolvedFlag[] => [
  {
    name: 'RELAY_SECRETS',
    value,
    source: value ? 'env' : 'default',
    graded: 'forced_off',
    description: 'secrets store',
  },
];
const secretsOn = flag(true);
const secretsOff = flag(false);

function presence(workers: LackingWorker[]) {
  const asked: [string, number][] = [];
  return {
    asked,
    lacking: (feature: string, fresh: number) => {
      asked.push([feature, fresh]);
      return Promise.resolve(workers);
    },
  };
}

describe('feature guard (REQ-223b)', () => {
  it('REQ-223b: turning RELAY_SECRETS on while a live worker lacks secret_refs is refused, naming it', async () => {
    const p = presence([
      { owner: 'worker-a', workerVersion: 'claim-features/1' },
      { owner: 'worker-b', workerVersion: null },
    ]);
    const refusals = await featureRefusals(secretsOn, p);
    expect(p.asked).toEqual([['secret_refs', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ feature: 'secret_refs', flag: 'RELAY_SECRETS' });
    const text = describeRefusals(refusals);
    expect(text).toContain('RELAY_SECRETS');
    expect(text).toContain('worker-a (claim-features/1)');
    expect(text).toContain('worker-b (no fresh presence row: older worker or not announcing)');
  });

  it('REQ-223b: with every live worker declaring it, the flag may turn on', async () => {
    expect(await featureRefusals(secretsOn, presence([]))).toEqual([]);
  });

  it('REQ-223b: with the flag off nothing is asked, so graded and step one start as before', async () => {
    const p = presence([{ owner: 'worker-a', workerVersion: null }]);
    expect(await featureRefusals(secretsOff, p)).toEqual([]);
    expect(p.asked).toEqual([]);
  });
});

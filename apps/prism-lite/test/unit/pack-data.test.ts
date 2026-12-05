import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, loadPrismConfig } from '../../src/config.js';
import { chainFor } from '../../src/domain/aliases.js';
import {
  BUNDLED_PACK_DIR,
  loadPackData,
  PACK_FILES,
  PackDataError,
  parsePackData,
} from '../../src/domain/pack-data.js';
import { costMicros, holdMicros } from '../../src/domain/prices.js';

const Item = z.record(z.string(), z.unknown());
const readRaw = (file: string): unknown => {
  const v: unknown = JSON.parse(readFileSync(join(BUNDLED_PACK_DIR, file), 'utf8'));
  return v;
};
const bundled = () => ({
  pricing: z.looseObject({ models: z.array(Item) }).parse(readRaw(PACK_FILES.pricing)),
  keys: z.looseObject({ keys: z.array(Item) }).parse(readRaw(PACK_FILES.keys)),
  config: Item.parse(readRaw(PACK_FILES.config)),
});

function at<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`no item ${String(i)}`);
  return item;
}

function problemsOf(raw: Parameters<typeof parsePackData>[0]): readonly string[] {
  try {
    parsePackData(raw);
  } catch (err) {
    if (err instanceof PackDataError) return err.problems;
    throw err;
  }
  return expect.unreachable('the pack parsed');
}

describe('Prism pack data', () => {
  it('REQ-521: the bundled pack loads with the brief alias names and short literal keys', async () => {
    const pack = await loadPackData(BUNDLED_PACK_DIR);
    expect(Object.keys(pack.routes)).toEqual(['fast', 'smart']);
    expect(chainFor('fast', pack.routes)).toEqual([
      { provider: 'alpha', model: 'alpha-small' },
      { provider: 'beta', model: 'beta-small' },
    ]);
    expect(pack.prices['alpha-small']).toEqual({
      provider: 'alpha',
      inputPerMillion: 150_000n,
      outputPerMillion: 600_000n,
    });
    expect(pack.keys.map((k) => k.id)).toEqual([
      'team-alpha',
      'team-beta',
      'team-throttled',
      'team-broke',
    ]);
    expect(pack.keys[0]).toMatchObject({
      key: 'prism-team-alpha',
      monthlyBudgetMicros: 5_000_000n,
    });
    expect(pack.keys.every((k) => k.key.length < 32)).toBe(true);
    expect(pack.maxRetries).toBe(2);
  });

  it('REQ-521: prices cost a call from the loaded table, not the built-in one', async () => {
    const pack = await loadPackData(BUNDLED_PACK_DIR);
    const prices = {
      ...pack.prices,
      'alpha-small': { inputPerMillion: 1_000_000n, outputPerMillion: 2_000_000n },
    };
    expect(costMicros('alpha-small', 1_000, 500, prices)).toBe(2_000n);
    expect(costMicros('alpha-small', 1_000, 500)).toBe(450n);
    const chain = chainFor('fast', pack.routes) ?? [];
    expect(holdMicros(chain, 1_000, 500, prices)).toBe(2_000n);
    expect(() => costMicros('toString', 1, 1, prices)).toThrow(/no price/);
  });

  it('REQ-521: reports every problem across the three files at once, with file and path', () => {
    const raw = bundled();
    at(raw.pricing.models, 0)['input'] = 0.1234567;
    at(raw.pricing.models, 1)['provider'] = 'gamma';
    at(raw.keys.keys, 0)['extra'] = true;
    raw.config['retry'] = { max_retries: 9 };
    const problems = problemsOf(raw);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^model_pricing\.json models\.0\.input: at most 6 decimal places/),
        expect.stringMatching(/^model_pricing\.json models\.1\.provider: /),
        expect.stringMatching(/^seed_keys\.json keys\.0: /),
        expect.stringMatching(/^gateway_config\.sample\.json retry\.max_retries: /),
      ]),
    );
    expect(problems).toHaveLength(4);
  });

  it('REQ-521: refuses a chain model with no price, an allowlist name that is no alias, and duplicates', () => {
    const raw = bundled();
    raw.config['aliases'] = {
      fast: { primary: 'alpha-small', fallbacks: ['gamma-small'] },
      smart: { primary: 'alpha-large', fallbacks: ['alpha-large'] },
    };
    at(raw.keys.keys, 1)['id'] = 'team-alpha';
    at(raw.keys.keys, 2)['key'] = 'prism-team-alpha';
    at(raw.keys.keys, 3)['allowed_models'] = ['auto'];
    const problems = problemsOf(raw);
    expect(problems).toEqual([
      'gateway_config.sample.json aliases.fast: gamma-small has no price',
      'gateway_config.sample.json aliases.smart: a model appears twice in the chain',
      'seed_keys.json keys.1: id team-alpha is used twice',
      'seed_keys.json keys.2: key value is used twice',
      'seed_keys.json keys.3: auto is not an alias in the config',
    ]);
    expect(problems.join(' ')).not.toContain('prism-team-alpha');
  });

  it('REQ-521: a key shorter than 8 characters or holding a space is refused', () => {
    const raw = bundled();
    at(raw.keys.keys, 0)['key'] = 'short';
    at(raw.keys.keys, 1)['key'] = 'has a space';
    expect(problemsOf(raw)).toEqual([
      expect.stringMatching(/^seed_keys\.json keys\.0\.key: /),
      expect.stringMatching(/^seed_keys\.json keys\.1\.key: /),
    ]);
  });

  it('REQ-521: a file that is missing or not JSON names the file, never its text', async () => {
    const missing: unknown = await loadPackData('/nonexistent-pack').catch((e: unknown) => e);
    expect(
      missing instanceof PackDataError ? missing.problems.map((p) => p.split(':')[0]) : [],
    ).toEqual(['model_pricing.json', 'seed_keys.json', 'gateway_config.sample.json']);
    const dir = mkdtempSync(join(tmpdir(), 'prism-pack-'));
    try {
      for (const file of Object.values(PACK_FILES)) {
        writeFileSync(join(dir, file), readFileSync(join(BUNDLED_PACK_DIR, file)));
      }
      writeFileSync(join(dir, PACK_FILES.keys), '{"keys": [{"key": "prism-team-alpha",');
      const err: unknown = await loadPackData(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PackDataError);
      expect(err instanceof PackDataError ? err.problems : []).toEqual([
        'seed_keys.json: not valid JSON',
      ]);
      expect(String(err)).not.toContain('prism-team-alpha');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const problems = problemsOf({ pricing: undefined, keys: undefined, config: undefined });
    expect(problems.map((p) => p.split(' ')[0])).toEqual([
      'model_pricing.json',
      'seed_keys.json',
      'gateway_config.sample.json',
    ]);
  });

  it("REQ-521: a pack key can't take Relay's demo key id", () => {
    const raw = bundled();
    at(raw.keys.keys, 0)['id'] = 'demo';
    expect(problemsOf(raw)).toEqual(['seed_keys.json keys.0.id: is reserved for the demo key']);
  });

  it('REQ-521: PRISM_PACK_DIR is optional and refused under RELAY_PROFILE=production', () => {
    const base = { PRISM_DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay' };
    expect(loadPrismConfig(base).packDir).toBeUndefined();
    expect(loadPrismConfig({ ...base, PRISM_PACK_DIR: '' }).packDir).toBeUndefined();
    expect(loadPrismConfig({ ...base, PRISM_PACK_DIR: '/data' }).packDir).toBe('/data');
    expect(
      loadPrismConfig({ ...base, RELAY_PROFILE: 'production', PRISM_PACK_DIR: '' }).packDir,
    ).toBeUndefined();
    expect(() =>
      loadPrismConfig({ ...base, RELAY_PROFILE: 'production', PRISM_PACK_DIR: '/data' }),
    ).toThrow(ConfigError);
  });
});

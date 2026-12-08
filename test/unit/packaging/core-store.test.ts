import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// The landing page says runs, approvals, traces and the audit log stay in your Postgres, with no
// other store (REQ-397). This holds the core compose file to it: the services `docker compose up`
// starts without a profile, and the only one that keeps data on a volume.
const compose: unknown = parse(
  readFileSync(fileURLToPath(new URL('../../../compose.yaml', import.meta.url)), 'utf8'),
);
const entries = (v: unknown): [string, unknown][] =>
  typeof v === 'object' && v !== null ? Object.entries(v) : [];
const field = (v: unknown, key: string): unknown => entries(v).find(([k]) => k === key)?.[1];

const core = entries(field(compose, 'services')).filter(
  ([, s]) => field(s, 'profiles') === undefined,
);

describe('one store in core compose (REQ-397)', () => {
  it('REQ-397: core compose starts Postgres, the migration, api, worker and the two pack mocks, and no other store', () => {
    expect(core.map(([name]) => name).sort()).toEqual([
      'api',
      'migrate',
      'mock-llm',
      'mock-world',
      'postgres',
      'worker',
    ]);
  });

  it('REQ-397: only Postgres keeps data on a named volume; the rest mount read-only files or nothing', () => {
    const named = core.flatMap(([name, s]) => {
      const mounts = field(s, 'volumes');
      return (Array.isArray(mounts) ? mounts : [])
        .map(String)
        .filter((m) => !m.startsWith('.') && !m.startsWith('/'))
        .map((m) => `${name}:${m}`);
    });
    expect(named).toEqual(['postgres:pgdata:/var/lib/postgresql/data']);
  });
});

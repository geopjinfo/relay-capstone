import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createIntegrationRepository,
  createUnitOfWork,
  type IntegrationRepository,
  type NewIntegrationOperation,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let uow: UnitOfWork<{ integrations: IntegrationRepository }>;

/** Runs one read in its own transaction. */
async function read<T>(fn: (r: IntegrationRepository) => Promise<T>): Promise<T> {
  const res = await uow.transaction(async ({ integrations }) => ({
    ok: true as const,
    value: await fn(integrations),
  }));
  return res.value;
}

beforeAll(async () => {
  db = await createTestDatabase();
  uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: 'ws_default' }),
  }));
});
afterAll(async () => {
  await db.drop();
});

const ref = (def: string) => ({ $ref: `#/$defs/${def}` });

function op(
  id: string,
  output: unknown,
  defNames: string[],
  path = `/${id}`,
  security: string[][] = [],
): NewIntegrationOperation {
  return {
    id,
    name: id,
    description: null,
    method: 'get',
    path,
    paramsSchema: { type: 'object', properties: {} },
    outputSchema: output,
    paramsCheck: {},
    outputCheck: {},
    defNames,
    tags: [],
    security,
  };
}

function store(
  name: string,
  sha: string,
  defs: Record<string, unknown>,
  operations: NewIntegrationOperation[],
) {
  return uow.transaction(async ({ integrations }) => {
    const r = await integrations.reserve(name);
    await integrations.addVersion({
      name,
      version: r.version,
      openapi: '3.1.0',
      title: 'T',
      apiVersion: '1',
      servers: [],
      specSha256: sha.repeat(64),
      sourceUrl: null,
      skipped: [],
      warnings: [],
      authSchemes: [],
      defs: new Map(Object.entries(defs)),
      operations,
    });
    return { ok: true as const, version: r.version };
  });
}

describe('IntegrationRepository.diffSides', () => {
  it('REQ-495: loads schemas only for operations whose schemas, endpoint, security or reached defs changed', async () => {
    const Pet = { type: 'object', properties: { name: { type: 'string' } } };
    const Tag = { type: 'string' };
    await store('Shop', 'a', { Pet, Tag }, [
      op('same', { type: 'string' }, []),
      op('viaDef', ref('Pet'), ['Pet']),
      op('moved', { type: 'string' }, []),
      op('ownSchema', { type: 'string' }, []),
      op('untouchedDef', ref('Tag'), ['Tag']),
      op('gone', { type: 'string' }, []),
      op('authMoved', { type: 'string' }, [], '/authMoved', [['key']]),
    ]);
    // Key order differs in the stored schema of `same`; jsonb compares by value.
    await store('Shop', 'b', { Pet: { ...Pet, required: ['name'] }, Tag }, [
      op('same', { type: 'string' }, []),
      op('viaDef', ref('Pet'), ['Pet']),
      op('moved', { type: 'string' }, [], '/v2/moved'),
      op('ownSchema', { type: 'integer' }, []),
      op('untouchedDef', ref('Tag'), ['Tag']),
      op('fresh', { type: 'string' }, []),
      op('authMoved', { type: 'string' }, [], '/authMoved', [['oauth']]),
    ]);

    const sides = await read((r) => r.diffSides('Shop', 1, 2));
    if (sides === null) throw new Error('both versions exist');
    const loaded = (s: typeof sides.after) =>
      s.operations.filter((o) => o.schemas !== null).map((o) => o.id);
    expect(sides.before.operations.map((o) => o.id)).toEqual([
      'same',
      'viaDef',
      'moved',
      'ownSchema',
      'untouchedDef',
      'gone',
      'authMoved',
    ]);
    expect(sides.after.operations.map((o) => o.id)).toContain('fresh');
    expect(loaded(sides.before)).toEqual(['viaDef', 'moved', 'ownSchema', 'authMoved']);
    expect(loaded(sides.after)).toEqual(['viaDef', 'moved', 'ownSchema', 'authMoved']);
    expect(sides.after.authKnown).toBe(true);
    expect(sides.after.operations.find((o) => o.id === 'authMoved')?.security).toEqual([['oauth']]);
    // Only the defs the loaded operations reach come back.
    expect([...sides.after.defs.keys()]).toEqual(['Pet']);
    expect(sides.after.defs.get('Pet')).toEqual({ ...Pet, required: ['name'] });
  });

  it('REQ-495: a version that is not stored gives null, and one version against itself loads nothing', async () => {
    await expect(read((r) => r.diffSides('Shop', 1, 9))).resolves.toBeNull();
    await expect(read((r) => r.diffSides('Nope', 1, 2))).resolves.toBeNull();
    const self = await read((r) => r.diffSides('Shop', 2, 2));
    expect(self?.after.operations.filter((o) => o.schemas !== null)).toEqual([]);
    expect(self?.after.defs.size).toBe(0);
    await expect(read((r) => r.currentVersion('Shop'))).resolves.toBe(2);
    await expect(read((r) => r.currentVersion('Nope'))).resolves.toBeNull();
  });
});

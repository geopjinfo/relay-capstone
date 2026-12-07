import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSpecImporter, IMPORT_WORKER_LIMITS } from '../../src/openapi-import-worker.js';

const pets = readFileSync(
  new URL('../../../../packages/openapi-import/test/unit/fixtures/pets-3.0.json', import.meta.url),
  'utf8',
);

/** A spec near the importer's 5 MB cap: thousands of operations, each with its own body schema. */
function bigSpec(operations: number, fields = 20): string {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < operations; i += 1) {
    const properties = Object.fromEntries(
      Array.from({ length: fields }, (_, p) => [
        `field_${String(p)}`,
        { type: 'string', maxLength: 80 },
      ]),
    );
    paths[`/things/${String(i)}`] = {
      post: {
        operationId: `make_${String(i)}`,
        requestBody: {
          content: { 'application/json': { schema: { type: 'object', properties } } },
        },
        responses: { '200': { description: 'ok' } },
      },
    };
  }
  return JSON.stringify({ openapi: '3.1.0', info: { title: 'Big', version: '1' }, paths });
}

describe('OpenAPI import worker thread', () => {
  it('REQ-493: imports a spec on its own thread and hands back the importer result', async () => {
    const result = await createSpecImporter()(pets);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.operations.map((o) => o.id)).toEqual([
      'listPets',
      'createPet',
      'showPet',
      'deletePet',
    ]);
  });

  it("REQ-493: the importer's own refusal comes back unchanged", async () => {
    const result = await createSpecImporter()('{"openapi": "2.0", "info": {}, "paths": {}}');
    expect(result).toMatchObject({ ok: false, code: 'unsupported_version' });
  });

  it('REQ-493: an import past its time budget is cut off and its slot frees once the thread is gone', async () => {
    // A thread that started and never answers: the budget, not start-up, is what ends it.
    const importer = createSpecImporter(
      { ...IMPORT_WORKER_LIMITS, timeoutMs: 300, maxConcurrent: 1 },
      () => undefined,
      new URL('data:text/javascript,setInterval(() => {}, 1000)'),
    );
    const started = performance.now();
    expect(await importer(pets)).toMatchObject({ ok: false, code: 'import_timeout' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    expect(await importer(pets)).toMatchObject({ ok: false, code: 'import_timeout' });
  });

  it('REQ-493: a real import of a large spec is cut off by a short budget', async () => {
    const result = await createSpecImporter({ ...IMPORT_WORKER_LIMITS, timeoutMs: 20 })(
      bigSpec(1_500),
    );
    expect(result).toMatchObject({ ok: false, code: 'import_timeout' });
  });

  it('REQ-493: a thread that answers with something other than an import result ends as a crash', async () => {
    const importer = createSpecImporter(
      IMPORT_WORKER_LIMITS,
      () => undefined,
      new URL(
        "data:text/javascript,import { parentPort } from 'node:worker_threads'; parentPort.postMessage({ nope: 1 })",
      ),
    );
    expect(await importer(pets)).toMatchObject({ ok: false, code: 'import_crashed' });
  });

  it('REQ-493: past the concurrency cap an import answers busy without starting a thread', async () => {
    const importer = createSpecImporter({ ...IMPORT_WORKER_LIMITS, maxConcurrent: 1 });
    const first = importer(pets);
    const second = await importer(pets);
    expect(second).toMatchObject({ ok: false, code: 'import_busy' });
    expect((await first).ok).toBe(true);
    // The slot is free again once the first one ends.
    expect((await importer(pets)).ok).toBe(true);
  });

  it('REQ-493: a thread that dies before answering ends as a crash, not a hung request', async () => {
    const errors: unknown[] = [];
    const importer = createSpecImporter(
      IMPORT_WORKER_LIMITS,
      (err) => {
        errors.push(err);
      },
      new URL('data:text/javascript,process.exit(3)'),
    );
    expect(await importer(pets)).toMatchObject({
      ok: false,
      code: 'import_crashed',
      message: 'the import stopped unexpectedly (exit 3)',
    });
    expect(errors).toEqual([]);
  });

  it('REQ-493: a thread that throws is logged and ends as a crash', async () => {
    const errors: unknown[] = [];
    const importer = createSpecImporter(
      IMPORT_WORKER_LIMITS,
      (err) => {
        errors.push(err);
      },
      new URL('data:text/javascript,throw new Error("boom")'),
    );
    expect(await importer(pets)).toMatchObject({ ok: false, code: 'import_crashed' });
    expect(errors).toEqual([expect.objectContaining({ message: 'boom' })]);
  });
});

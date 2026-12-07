import { readFileSync } from 'node:fs';
import { importOpenApi } from '@relay/openapi-import';
import { describe, expect, it } from 'vitest';
import { judge, parseManifest, type CorpusEntry } from '../../../examples/openapi-corpus/corpus.js';

// The pinned vendor half of the importer corpus (REQ-496). `pnpm eval:openapi` runs it against the
// network; these tests keep the manifest honest and the verdict logic right without it.
const manifestJson: unknown = JSON.parse(
  readFileSync(new URL('../../../examples/openapi-corpus/manifest.json', import.meta.url), 'utf8'),
);
const pets = readFileSync(
  new URL('../../../packages/openapi-import/test/unit/fixtures/pets-3.0.json', import.meta.url),
  'utf8',
);

const entry = (expect: CorpusEntry['expect']): CorpusEntry => ({
  name: 'pets',
  url: `https://raw.githubusercontent.com/o/r/${'a'.repeat(40)}/pets.json`,
  sha256: 'b'.repeat(64),
  licence: 'MIT',
  expect,
});

function withEntry(patch: Record<string, unknown>): unknown {
  return {
    entries: [
      {
        name: 'x',
        url: `https://raw.githubusercontent.com/o/r/${'c'.repeat(40)}/spec.json`,
        sha256: 'd'.repeat(64),
        licence: 'MIT',
        expect: { operations: 1, skipped: {} },
        ...patch,
      },
    ],
  };
}

describe('OpenAPI vendor corpus manifest', () => {
  it('REQ-496: pins Stripe, GitHub, Twilio and the OpenAPI Petstore examples to commits and hashes', () => {
    const entries = parseManifest(manifestJson);
    expect(entries.map((e) => e.name)).toEqual([
      'stripe',
      'github',
      'twilio-api-v2010',
      'twilio-messaging-v1-yaml',
      'petstore-3.0',
      'petstore-expanded-3.0',
      'scopes-3.1',
    ]);
    // Stripe's form-encoded request bodies are the only skips the corpus accepts.
    for (const e of entries)
      expect([e.name, Object.keys(e.expect.skipped)]).toEqual([
        e.name,
        e.name === 'stripe' ? ['unsupported_body'] : [],
      ]);
  });

  it('REQ-496: refuses an entry on a branch name, without a full hash, or named twice', () => {
    expect(() =>
      parseManifest(withEntry({ url: 'https://raw.githubusercontent.com/o/r/main/spec.json' })),
    ).toThrow(/full commit SHA/);
    const dotted = `https://raw.githubusercontent.com/o/r/${'c'.repeat(40)}/../main/spec.json`;
    expect(() => parseManifest(withEntry({ url: dotted }))).toThrow(/full commit SHA/);
    expect(() => parseManifest(withEntry({ url: 'https://example.com/spec.json' }))).toThrow(
      /full commit SHA/,
    );
    expect(() => parseManifest(withEntry({ sha256: 'abc' }))).toThrow(/64 hex/);
    expect(() => parseManifest(withEntry({ expect: { operations: -1, skipped: {} } }))).toThrow(
      /whole number/,
    );
    expect(() => parseManifest(withEntry({ expect: { operations: 1, skipped: [] } }))).toThrow(
      /skipped must be an object/,
    );
    const one = {
      name: 'x',
      url: `https://raw.githubusercontent.com/o/r/${'c'.repeat(40)}/spec.json`,
      sha256: 'd'.repeat(64),
      licence: 'MIT',
      expect: { operations: 1, skipped: {} },
    };
    const twice = { entries: [one, one] };
    expect(() => parseManifest(twice)).toThrow(/repeats x/);
  });

  it('REQ-496: passes a spec that imports as recorded and names every difference otherwise', () => {
    const result = importOpenApi(pets);
    expect(judge(entry({ operations: 4, skipped: {} }), result)).toEqual([]);
    expect(judge(entry({ operations: 5, skipped: { unsupported_body: 1 } }), result)).toEqual([
      'imported 4 operations, expected 5',
      'skipped 0 as unsupported_body, expected 1',
    ]);
    const refused = judge(
      entry({ operations: 3, skipped: {} }),
      importOpenApi('{"swagger":"2.0"}'),
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatch(/^refused: unsupported_version/);
  });
});

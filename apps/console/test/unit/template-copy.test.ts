import { readFileSync, readdirSync } from 'node:fs';
import { TemplateManifest } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../src/copy/copy.js';

const root = new URL('../../../../templates/', import.meta.url);
const manifests = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) =>
    TemplateManifest.parse(
      JSON.parse(readFileSync(new URL(`${name}/manifest.json`, root), 'utf8')),
    ),
  );

// The gallery shows a template's name, description and "why Relay" line as product copy.
describe('template copy', () => {
  it.each(manifests.map((m) => [m.id, m] as const))(
    'REQ-344: %s reads in the product voice and passes the claims check',
    (_id, { definition, why }) => {
      for (const text of [definition.name, definition.description ?? '', why ?? '']) {
        expect(claimProblems(text), text).toEqual([]);
      }
    },
  );
});

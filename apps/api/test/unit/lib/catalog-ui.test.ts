import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CatalogUi, JsonObject } from '@relay/contract';
import { CATALOG_UI } from '../../../src/lib/catalog-ui.js';

const PackParam = z.object({ enum: z.array(z.string()).optional() });
type PackParam = z.infer<typeof PackParam>;
const PackEntries = z.array(
  z.object({
    type: z.string(),
    params: z.record(z.string(), PackParam).optional(),
    config: z.record(z.string(), PackParam).optional(),
  }),
);
type PackEntry = z.infer<typeof PackEntries>[number];

const pack = JsonObject.parse(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

function checkEntries(
  kind: 'nodes' | 'triggers',
  entries: readonly PackEntry[],
  fieldsOf: (e: PackEntry) => Record<string, PackParam>,
): void {
  const overlay = CATALOG_UI[kind];
  expect(Object.keys(overlay).sort()).toEqual(entries.map((e) => e.type).sort());
  for (const entry of entries) {
    const ui = overlay[entry.type];
    if (ui === undefined) throw new Error(`no overlay for ${entry.type}`);
    const fields = fieldsOf(entry);
    // Every field has a label, and the overlay names no field the catalog doesn't have.
    expect(Object.keys(ui.fields).sort(), entry.type).toEqual(Object.keys(fields).sort());
    for (const [name, field] of Object.entries(ui.fields)) {
      const values = fields[name]?.enum;
      if (field.option_labels !== undefined || values !== undefined) {
        expect(Object.keys(field.option_labels ?? {}), `${entry.type}.${name}`).toEqual(
          values ?? [],
        );
        expect(field.widget, `${entry.type}.${name}`).toBe('select');
      }
    }
  }
}

describe('catalog UI overlay', () => {
  it('REQ-311: labels every pack node param and trigger config key, and nothing else', () => {
    expect(() => CatalogUi.parse(CATALOG_UI)).not.toThrow();
    checkEntries('nodes', PackEntries.parse(pack['nodes']), (e) => e.params ?? {});
    checkEntries('triggers', PackEntries.parse(pack['triggers']), (e) => e.config ?? {});
  });

  it('REQ-311: plain words only, with no claim the copy rules forbid', () => {
    const text = JSON.stringify(CATALOG_UI);
    expect(text).not.toMatch(/exactly-once|never fails|oops|!/i);
    expect(text).not.toMatch(/\bwe\b/i);
  });
});

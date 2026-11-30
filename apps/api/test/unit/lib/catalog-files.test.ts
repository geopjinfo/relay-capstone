import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG_FILE } from '@relay/engine';
import { catalogFilesFor } from '../../../src/lib/catalog-files.js';

describe('catalogFilesFor', () => {
  it('REQ-222: serves the extension file only when the validator loaded it', () => {
    const pack = { triggers: [], nodes: [] };
    expect(catalogFilesFor(pack, false)).toEqual({ pack, extension: null });
    expect(catalogFilesFor(pack, true)).toEqual({ pack, extension: EXTENSION_CATALOG_FILE });
    expect(() => catalogFilesFor([], false)).toThrow('not a JSON object');
  });
});

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { currentSuiteIds, singlePinnedIds } from '../../../scripts/single-mode-ids.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

describe('single-mode pin', () => {
  it('REQ-702: every test id pinned at the start of v3 is still collected', () => {
    const pinned = singlePinnedIds(root);
    // Never empty, or this would pass by deleting the file.
    expect(pinned.length).toBeGreaterThan(8000);
    const current = new Set(currentSuiteIds(root));
    expect(pinned.filter((id) => !current.has(id))).toEqual([]);
  }, 240_000);
});

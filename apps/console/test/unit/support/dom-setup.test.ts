// @vitest-environment jsdom
import '../../support/dom.js';
import { getConfig } from '@testing-library/react';
import { expect, it } from 'vitest';

// Under a loaded suite a file's first signed-in page took 1.1 to 1.5 s to show and the longest
// keyboard tests passed 5 s, so the console setup gives both more room (D-1552).
it('REQ-359, REQ-252: async queries wait 3 s for a page under suite load', () => {
  expect(getConfig().asyncUtilTimeout).toBe(3_000);
});

it('REQ-359, REQ-252: a console test gets 10 s under suite load', ({ task }) => {
  expect(task.timeout).toBe(10_000);
});

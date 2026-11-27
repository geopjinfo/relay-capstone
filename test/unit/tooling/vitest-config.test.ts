import { describe, expect, it } from 'vitest';
import { addonExcludes, LEVELS } from '../../../vitest.config.js';

// PLAYBOOK §4: the graded suite is every test except the add-on ones. Vitest matches
// exclude globs against each project's own root, so the list is rewritten per project.
describe('graded suite excludes', () => {
  it('drops a whole add-on workspace', () => {
    expect(addonExcludes('packages/nl-compiler')).toEqual(['**']);
    expect(addonExcludes('apps/mcp-server')).toEqual(['**']);
  });

  it("drops the api's add-on test files relative to the api root", () => {
    expect(addonExcludes('apps/api')).toEqual(['test/**/compile-*', 'test/**/run-token*']);
  });

  it('keeps root-relative globs for the cross-app tests', () => {
    expect(addonExcludes('.')).toEqual(
      expect.arrayContaining(['examples/**', 'test/adversarial/support-triage.test.ts']),
    );
  });

  it('excludes nothing in a core workspace', () => {
    expect(addonExcludes('packages/engine')).toEqual([]);
  });
});

describe('test levels', () => {
  it('runs the adversarial tests in the root project', () => {
    expect(LEVELS.adversarial).toEqual(['test/adversarial/**/*.test.ts']);
  });
});

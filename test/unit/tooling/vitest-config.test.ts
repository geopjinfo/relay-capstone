import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import config, { addonExcludes, LEVELS } from '../../../vitest.config.js';

// PLAYBOOK §4: the graded suite is every test except the add-on ones. Vitest matches
// exclude globs against each project's own root, so the list is rewritten per project.
describe('graded suite excludes', () => {
  it('drops a whole add-on workspace', () => {
    expect(addonExcludes('packages/nl-compiler')).toEqual(['**']);
    expect(addonExcludes('apps/mcp-server')).toEqual(['**']);
  });

  it("drops the api's add-on test files relative to the api root", () => {
    expect(addonExcludes('apps/api')).toEqual([
      'test/**/compile-*',
      'test/**/run-token*',
      'test/**/redis-*',
    ]);
  });

  it('keeps root-relative globs for the cross-app tests', () => {
    expect(addonExcludes('.')).toEqual(
      expect.arrayContaining(['examples/**', 'test/adversarial/support-triage.test.ts']),
    );
  });

  it('excludes nothing in a core workspace', () => {
    expect(addonExcludes('packages/engine')).toEqual([]);
  });

  it('REQ-597: collects the Prism connection-limit case only in the add-on workspace', () => {
    const core = new URL('../../e2e/db-roles.e2e.test.ts', import.meta.url);
    const addon = new URL(
      '../../../apps/prism-lite/test/e2e/database-role.e2e.test.ts',
      import.meta.url,
    );
    expect(readFileSync(core, 'utf8')).not.toContain('REQ-597');
    expect(readFileSync(addon, 'utf8')).toContain('REQ-597');
    expect(addonExcludes('apps/prism-lite')).toEqual(['**']);
  });
});

describe('test levels', () => {
  it('runs the adversarial tests in the root project', () => {
    expect(LEVELS.adversarial).toEqual(['test/adversarial/**/*.test.ts']);
  });
});

// A fresh clone has no dist/, so every place Vitest resolves a workspace import has to read src.
// Global setup files (postgres-global-setup.ts imports @relay/db) load in the __vitest__
// environment, which takes neither resolve.conditions nor ssr.resolve.conditions.
describe('workspace imports without a build', () => {
  it('reads @relay/source in the client, ssr and global-setup environments', () => {
    const resolved =
      typeof config === 'function' ? config({ mode: 'test', command: 'serve' }) : config;
    expect(resolved.resolve?.conditions).toContain('@relay/source');
    expect(resolved.ssr?.resolve?.conditions).toContain('@relay/source');
    expect(resolved.environments?.['__vitest__']?.resolve?.conditions).toContain('@relay/source');
  });
});

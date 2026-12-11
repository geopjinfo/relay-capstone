import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SERVICES = join(import.meta.dirname, '..', '..', '..', 'apps', 'api', 'src', 'services');

// Helpers in services/ without the -service suffix (D-2628). Most call a service, a logger or a
// repository, so lib/ can't hold them. account-email-templates, recovery-plan and workspace-key
// are pure and move to lib/ once the open PRs editing them land. The list only shrinks.
// Lower it as entries leave; never raise it.
const HELPERS_CAP = 18;

const HELPERS = [
  'account-email-templates.ts',
  'ai-health.ts',
  'audit.ts',
  'auth-audit.ts',
  'child-run-router.ts',
  'compile-binding.ts',
  'failure-router.ts',
  'knowledge-base-reads.ts',
  'operation-reads.ts',
  'operator-ai-key.ts',
  'plan-gate.ts',
  'provider-connection-audit.ts',
  'recovery-plan.ts',
  'rerun-preview.ts',
  'result.ts',
  'signup-guard.ts',
  'webhook-deriver.ts',
  'workspace-key.ts',
];

describe('api services folder', () => {
  it('REQ-650: a file in services/ is a -service.ts use case or a listed helper', () => {
    const entries = readdirSync(SERVICES, { withFileTypes: true });
    // No subfolders: a helper tucked one level down would dodge the list.
    expect(entries.filter((e) => !e.isFile()).map((e) => e.name)).toEqual([]);
    const others = entries.map((e) => e.name).filter((name) => !name.endsWith('-service.ts'));
    expect(others.filter((name) => !HELPERS.includes(name))).toEqual([]);
    expect(HELPERS.filter((name) => !others.includes(name))).toEqual([]);
  });

  it('REQ-650: the helper list only shrinks', () => {
    expect(HELPERS.length).toBeLessThanOrEqual(HELPERS_CAP);
  });
});

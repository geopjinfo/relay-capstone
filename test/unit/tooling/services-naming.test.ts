import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SERVICES = join(import.meta.dirname, '..', '..', '..', 'apps', 'api', 'src', 'services');

// Helpers in services/ without the -service suffix (D-2628). Most call a service, a logger or a
// repository, so lib/ can't hold them. account-email-templates, recovery-plan and workspace-key
// are pure and move to lib/ once the open PRs editing them land. The list only shrinks.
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
    const others = readdirSync(SERVICES).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('-service.ts'),
    );
    expect(others.filter((name) => !HELPERS.includes(name))).toEqual([]);
    expect(HELPERS.filter((name) => !others.includes(name))).toEqual([]);
  });
});

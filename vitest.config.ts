import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig, type TestProjectInlineConfiguration } from 'vitest/config';

// Add-on tests (priority A REQs) that `pnpm test:graded` leaves out, as paths from the repo
// root. Kept here only (PLAYBOOK §4).
export const ADDON_TESTS = [
  'packages/nl-compiler/**',
  'apps/prism-lite/**',
  'apps/trustdesk/**',
  // Demo deployment only (REQ-491): never part of a graded stack.
  'apps/chaos/**',
  'apps/mcp-server/**',
  'examples/**',
  'apps/api/test/**/compile-*',
  'apps/api/test/**/run-token*',
  'test/adversarial/support-triage.test.ts',
  'test/adversarial/triage-corpus.test.ts',
  'test/adversarial/triage-eval.test.ts',
  'test/adversarial/trustdesk-workflow.test.ts',
  'test/adversarial/guard-corpus.test.ts',
  'test/adversarial/trustdesk-eval.test.ts',
  'test/adversarial/nl-draft-approvals.test.ts',
  'test/unit/examples/eval-publish.test.ts',
  'test/unit/examples/nl-eval-publish.test.ts',
  'test/unit/examples/nl-eval-suites.test.ts',
  // Not an add-on, but it starts a Valkey container, and graded runs on Postgres alone (D-1450).
  'packages/adapters-redis/**',
  'apps/api/test/**/redis-*',
];

// ADDON_TESTS globs for add-ons not built yet; every other glob must match a file (REQ-204).
export const PLANNED_ADDON_TESTS = ['apps/api/test/**/run-token*'];

// Vitest matches exclude globs against each project's root, so rewrite them per project.
export function addonExcludes(root: string): string[] {
  if (root === '.') return ADDON_TESTS.filter((g) => !/^(apps|packages)\//.test(g));
  return ADDON_TESTS.flatMap((g) => {
    if (g === `${root}/**`) return ['**'];
    return g.startsWith(`${root}/`) ? [g.slice(root.length + 1)] : [];
  });
}

// Files are picked by suffix, so one level can run across every workspace (ADR-0001).
// Adversarial tests live only in the root test/ folder.
export const LEVELS = {
  unit: ['test/unit/**/*.test.{ts,tsx}', 'test/component/**/*.test.{ts,tsx}'],
  int: ['test/integration/**/*.int.test.ts'],
  e2e: ['test/e2e/**/*.e2e.test.ts'],
  adversarial: ['test/adversarial/**/*.test.ts'],
} as const;
const NOT_UNIT = ['**/*.int.test.ts', '**/*.e2e.test.ts'];

// Levels that talk to Postgres get one container per project, migrated once (SAD 13).
const POSTGRES_SETUP = fileURLToPath(
  new URL('./test/harness/postgres-global-setup.ts', import.meta.url),
);
const NEEDS_POSTGRES = new Set(['int', 'e2e', 'adversarial']);

const workspaces = ['apps', 'packages'].flatMap((group) =>
  existsSync(group)
    ? readdirSync(group, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(`${group}/${d.name}/package.json`))
        .map((d) => `${group}/${d.name}`)
    : [],
);

function projectsFor(
  root: string,
  name: string,
  graded: boolean,
): TestProjectInlineConfiguration[] {
  return Object.entries(LEVELS)
    .filter(([level]) => level !== 'adversarial' || root === '.')
    .map(([level, include]) => ({
      extends: true,
      test: {
        name: `${name}:${level}`,
        root,
        include: [...include],
        globalSetup: NEEDS_POSTGRES.has(level) ? [POSTGRES_SETUP] : [],
        // e2e files share the mock world's fixed port 9210, so they run one after another
        // instead of waiting on each other's lock (D-134).
        ...(level === 'e2e' ? { fileParallelism: false } : {}),
        exclude: [
          '**/node_modules/**',
          '**/dist/**',
          ...(level === 'unit' ? NOT_UNIT : []),
          ...(graded ? addonExcludes(root) : []),
        ],
      },
    }));
}

// Real-browser tests (REQ-203b, D-281) need Chromium, so they run only with `--mode browser`
// (`pnpm test:browser`, which `pnpm ci:local` runs) and stay out of `pnpm test`, ci.yml and the
// graded set. Postgres as for e2e.
export const BROWSER_TESTS = 'test/browser/**/*.browser.test.ts';
const BROWSER_PROJECT: TestProjectInlineConfiguration = {
  extends: true,
  test: {
    name: 'root:browser',
    root: '.',
    include: [BROWSER_TESTS],
    globalSetup: [POSTGRES_SETUP],
    fileParallelism: false,
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
};

// The real-API and vendor duplicate drills (REQ-483, REQ-592) call real vendors with sandbox
// keys, so they run only by hand with `--mode drills` (`pnpm drill:real-api`,
// `pnpm drill:vendors`), never in `pnpm test`, CI or graded.
export const DRILL_TESTS = 'test/drills/**/*.drill.ts';
const DRILL_PROJECT: TestProjectInlineConfiguration = {
  extends: true,
  test: {
    name: 'root:drills',
    root: '.',
    include: [DRILL_TESTS],
    globalSetup: [POSTGRES_SETUP],
    fileParallelism: false,
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
};

export default defineConfig(({ mode }) => ({
  // Workspace imports read src, so tests never need a build (ADR-0001). Node tests resolve
  // through ssr, DOM tests through resolve; listing conditions replaces Vite's defaults.
  resolve: { conditions: ['@relay/source', ...defaultClientConditions] },
  ssr: { resolve: { conditions: ['@relay/source', ...defaultServerConditions] } },
  // Global setup files load in Vitest's own environment, which takes neither of the above.
  environments: {
    __vitest__: { resolve: { conditions: ['@relay/source', ...defaultServerConditions] } },
  },
  test: {
    passWithNoTests: true,
    // Half the cores by default, so a run leaves room for Postgres and a parallel lane on a
    // small machine (D-298); RELAY_TEST_MAX_WORKERS overrides it, as a count or a percentage.
    maxWorkers: process.env['RELAY_TEST_MAX_WORKERS'] ?? '50%',
    // `pnpm test:coverage` fails under these floors (D-264). All product src counts, so a
    // file no test loads drags the total down. Floors sit about 1.5 points under the measured
    // numbers so random property-test seeds can't flip the gate.
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts'],
      exclude: ['**/*.d.ts'],
      reporter: ['text-summary'],
      thresholds: { lines: 91, statements: 90, functions: 92, branches: 88 },
    },
    projects: [
      ...(mode === 'browser' ? [BROWSER_PROJECT] : []),
      ...(mode === 'drills' ? [DRILL_PROJECT] : []),
      ...projectsFor('.', 'root', mode === 'graded'),
      ...workspaces.flatMap((dir) => projectsFor(dir, dir.split('/')[1] ?? dir, mode === 'graded')),
    ],
  },
}));

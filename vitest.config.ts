import { existsSync, readdirSync } from 'node:fs';
import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig, type TestProjectInlineConfiguration } from 'vitest/config';

// Add-on tests (priority A REQs) that `pnpm test:graded` leaves out. Kept here only (PLAYBOOK §4).
export const ADDON_TESTS = [
  'packages/nl-compiler/**',
  'apps/prism-lite/**',
  'apps/mcp-server/**',
  'examples/**',
  'apps/api/test/**/compile-*',
  'apps/api/test/**/run-token*',
  'test/adversarial/support-triage.test.ts',
  'test/adversarial/triage-corpus.test.ts',
];

// Files are picked by suffix, so one level can run across every workspace (ADR-0001).
const LEVELS = {
  unit: ['test/unit/**/*.test.{ts,tsx}', 'test/component/**/*.test.{ts,tsx}'],
  int: ['test/integration/**/*.int.test.ts'],
  e2e: ['test/e2e/**/*.e2e.test.ts'],
} as const;
const NOT_UNIT = ['**/*.int.test.ts', '**/*.e2e.test.ts'];

const workspaces = ['apps', 'packages'].flatMap((group) =>
  existsSync(group)
    ? readdirSync(group, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(`${group}/${d.name}/package.json`))
        .map((d) => `${group}/${d.name}`)
    : [],
);

function projectsFor(root: string, name: string): TestProjectInlineConfiguration[] {
  return Object.entries(LEVELS).map(([level, include]) => ({
    extends: true,
    test: {
      name: `${name}:${level}`,
      root,
      include: [...include],
      exclude: ['**/node_modules/**', '**/dist/**', ...(level === 'unit' ? NOT_UNIT : [])],
    },
  }));
}

export default defineConfig(({ mode }) => ({
  // Workspace imports read src, so tests never need a build (ADR-0001). Node tests resolve
  // through ssr, DOM tests through resolve; listing conditions replaces Vite's defaults.
  resolve: { conditions: ['@relay/source', ...defaultClientConditions] },
  ssr: { resolve: { conditions: ['@relay/source', ...defaultServerConditions] } },
  test: {
    passWithNoTests: true,
    exclude: mode === 'graded' ? ADDON_TESTS.map((g) => `**/${g}`) : [],
    projects: [
      ...projectsFor('.', 'root'),
      ...workspaces.flatMap((dir) => projectsFor(dir, dir.split('/')[1] ?? dir)),
    ],
  },
}));

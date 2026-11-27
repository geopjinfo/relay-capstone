import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// CODING_STANDARDS §4. Flat config replaces a rule's options per block instead of merging,
// so each folder's block repeats the shared lists.
const SQL_RAW = {
  selector: "CallExpression[callee.object.name='sql'][callee.property.name='raw']",
  message: 'sql.raw is banned under src/; use bound parameters (CODING_STANDARDS §9).',
};
const PROCESS_ENV = {
  selector: "MemberExpression[object.name='process'][property.name='env']",
  message: 'Read env only in config.ts, through its Zod schema.',
};
const INNER_HTML = {
  selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
  message: 'No dangerouslySetInnerHTML; model output is untrusted.',
};

const ban = (group, message, allowTypeImports = false) => ({ group, message, allowTypeImports });
const COMMON = [
  ban(['@relay/*/**'], 'Import another package through its index only.'),
  ban(['**/packages/**', '**/apps/**'], 'Import another workspace by its @relay name.'),
  ban(['**/examples/**', '**/test/**'], 'src never imports examples or tests.'),
  ban(
    ['@relay/api', '@relay/worker', '@relay/console', '@relay/mcp-server'],
    'Apps are not libraries.',
  ),
];
const IO = [
  'fs',
  'fs/*',
  'node:fs',
  'node:fs/*',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'child_process',
  'node:child_process',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
];

const LAYERS = [
  [
    'apps/*/src/routes/**',
    [
      ban(['**/services/**', '**/repositories/**'], 'Routes call controllers only.'),
      ban(['@relay/db', '@relay/clients'], 'Routes call controllers only.'),
    ],
  ],
  [
    'apps/*/src/controllers/**',
    [
      ban(['fastify', '@fastify/*'], 'Controllers use fastify types only.', true),
      ban(['@relay/db', '@relay/clients'], 'Controllers call services only.'),
    ],
  ],
  [
    'apps/*/src/services/**',
    [
      ban(['@relay/db'], 'Services take repository interfaces as types; main.ts wires them.', true),
      ban(
        ['fastify', '@fastify/*', 'pg', 'kysely', 'undici', '@relay/clients'],
        'Services reach I/O through ports and repositories.',
      ),
    ],
  ],
  ['apps/worker/src/**', [ban(['@relay/nl-compiler'], 'The compiler is an api route only.')]],
  [
    'packages/engine/src/**',
    [
      ban(
        [
          '@relay/db',
          '@relay/clients',
          '@relay/nl-compiler',
          'fastify',
          '@fastify/*',
          'pg',
          'kysely',
          'undici',
          ...IO,
        ],
        'The engine does no I/O.',
      ),
    ],
  ],
  [
    'packages/db/src/**',
    [
      ban(
        ['@relay/clients', 'fastify', '@fastify/*', '**/services/**'],
        'Repositories only reach Postgres.',
      ),
    ],
  ],
  [
    'packages/clients/src/**',
    [
      ban(
        ['@relay/db', 'fastify', '@fastify/*', '**/services/**'],
        'Clients only make outbound calls.',
      ),
    ],
  ],
  [
    'apps/console/src/**',
    [
      ban(['@relay/contract'], 'The console imports contract types only.', true),
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients'],
        'The console talks to the api over HTTP.',
      ),
      ban(['node:*', ...IO, 'path', 'os', 'crypto'], 'The console runs in the browser.'),
    ],
  ],
];

function boundaryBlocks() {
  const SRC = ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'];
  // main.ts is the composition root: it may see every layer, so only the shared bans apply.
  const imports = (extra) => ({
    '@typescript-eslint/no-restricted-imports': ['error', { patterns: [...COMMON, ...extra] }],
  });
  return [
    {
      files: ['**/src/**/*.{ts,tsx}'],
      rules: { 'no-restricted-syntax': ['error', SQL_RAW, PROCESS_ENV] },
    },
    { files: ['**/src/**/config.ts'], rules: { 'no-restricted-syntax': ['error', SQL_RAW] } },
    {
      files: ['apps/console/src/**/*.{ts,tsx}'],
      rules: { 'no-restricted-syntax': ['error', SQL_RAW, PROCESS_ENV, INNER_HTML] },
    },
    { files: SRC, rules: imports([]) },
    ...LAYERS.map(([dir, extra]) => ({ files: [`${dir}/*.{ts,tsx}`], rules: imports(extra) })),
  ];
}

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'pack/**',
      // These break the rules on purpose; the REQ-068 test lints them with ignore off.
      'test/unit/tooling/fixtures/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: { allowDefaultProject: ['*.config.js', 'scripts/*.mjs'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // CODING_STANDARDS §4 item 4: each one on as an error, whatever the preset says.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-expect-error': 'allow-with-description',
          minimumDescriptionLength: 10,
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: true },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/prefer-readonly': 'error',
      'no-eval': 'error',
      'no-new-func': 'error',
    },
  },
  ...boundaryBlocks(),
  {
    ...reactHooks.configs.flat.recommended,
    files: ['apps/console/src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    rules: { '@typescript-eslint/explicit-module-boundary-types': 'error' },
  },
  {
    files: ['**/*.{js,mjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
);

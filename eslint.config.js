import { builtinModules } from 'node:module';
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// CODING_STANDARDS §4. Flat config replaces a rule's options per block instead of merging,
// so every block below carries the full list for its folder: the shared bans, the app or
// package row, and the layer row. More specific folders come later and win.
const SQL_RAW = {
  selector:
    "CallExpression[callee.object.name='sql']:matches([callee.property.name='raw'], [callee.property.value='raw'])",
  message: 'sql.raw is banned under src/; use bound parameters (CODING_STANDARDS §9).',
};
const PROCESS_ENV = [
  {
    selector:
      "MemberExpression[object.name='process']:matches([property.name='env'], [property.value='env'])",
    message: 'Read env only in an app config.ts, through its Zod schema.',
  },
  {
    selector: "VariableDeclarator[init.name='process'] > ObjectPattern > Property[key.name='env']",
    message: 'Read env only in an app config.ts, through its Zod schema.',
  },
];
const DYNAMIC_IMPORT = {
  selector: 'ImportExpression',
  message: 'Static imports only, so the boundary rules can see every edge.',
};
const INNER_HTML = [
  {
    selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
    message: 'No dangerouslySetInnerHTML; model output is untrusted (REQ-040).',
  },
  {
    selector: "Property[key.name='dangerouslySetInnerHTML']",
    message: 'No dangerouslySetInnerHTML; model output is untrusted (REQ-040).',
  },
];

const ban = (group, message, allowTypeImports = false) => ({ group, message, allowTypeImports });
const BASE = [
  ban(['@relay/*/**'], 'Import another package through its index only.'),
  ban(['**/packages/**', '**/apps/**'], 'Import another workspace by its @relay name.'),
  ban(['**/examples/**', '**/test/**'], 'src never imports examples or tests.'),
  ban(
    [
      '@relay/api',
      '@relay/worker',
      '@relay/console',
      '@relay/mcp-server',
      '@relay/prism-lite',
      '@relay/trustdesk',
    ],
    'Apps are not libraries.',
  ),
];
// ADR-0005: libraries refused for CSP or bundle cost, and the motion tiers kept to their places.
const ANIMATION_LIBS = ban(
  ['lottie-web', '@rive-app/*', '@lottiefiles/*', 'gsap', 'gsap/*', '@number-flow/*'],
  'Banned by ADR-0005 (CSP or bundle cost); animate through src/motion.',
);
// A regex, because a gitignore-style 'motion' would also match motion/mini.
const MOTION_HYBRID = {
  regex: '^(motion|framer-motion(/.*)?)$',
  message:
    'Use motion/mini or motion/react-mini (ADR-0005 tiers); the full motion entry is about 27 KB.',
};
const MOTION_REACT = ban(
  ['motion/react', 'motion/react-m', 'motion/react-client'],
  'motion/react is tier 3, for the builder and graph chunk only (ADR-0005).',
);
// Tiers 1 and 2 only through src/motion, whose wrappers allow rule 3 properties and token
// timings only, so no call site can animate layout or pass a raw duration (REQ-356).
const MOTION_DIRECT = ban(
  ['motion/mini', 'motion/react-mini'],
  'Animate through src/motion (ADR-0005): its wrappers keep to rule 3 properties and the tokens.',
);
// Any 'popLayout' string in console source, however it reaches `mode`: JSX, props, templates
// or a variable. No other console string is spelled that way.
const POP_LAYOUT = [
  {
    selector: "Literal[value='popLayout']",
    message: 'AnimatePresence mode="popLayout" injects a <style> the CSP blocks (ADR-0005).',
  },
  {
    selector: "TemplateElement[value.raw='popLayout']",
    message: 'AnimatePresence mode="popLayout" injects a <style> the CSP blocks (ADR-0005).',
  },
];
const NO_NL = ban(
  ['@relay/nl-compiler'],
  'Only api compile-* files and main.ts import the compiler.',
);
const NO_ADAPTERS = ban(
  [
    '@relay/db',
    '@relay/clients',
    'pg',
    'kysely',
    '**/adapters/**',
    '**/clients/**',
    '**/data/**',
    '**/datasource/**',
    '**/repositories/**',
  ],
  'Domain code takes infrastructure ports and composition supplies the adapters.',
);
const IO = [
  'fs',
  'fs/*',
  'net',
  'http',
  'https',
  'http2',
  'tls',
  'child_process',
  'cluster',
  'dgram',
  'dns',
  'dns/*',
  'worker_threads',
  'process',
  'inspector',
  'v8',
  'vm',
  'repl',
].flatMap((m) => [m, `node:${m}`]);
const NODE_BUILTINS = [...builtinModules, 'node:*'];
const IO_CLIENTS = ['fastify', '@fastify/*', 'pg', 'kysely', 'undici'];

// Dependencies point down only (CODING_STANDARDS §1): no file imports a layer above its own.
// Types included, so a port lives with the layer that owns it rather than the one that calls it.
const ABOVE = {
  controllers: ['**/routes/**'],
  services: ['**/routes/**', '**/controllers/**', '**/runner/**'],
  repositories: ['**/routes/**', '**/controllers/**', '**/runner/**', '**/services/**'],
};
const LIB_IO = ban(
  ['@relay/db', '@relay/clients', 'fastify', '@fastify/*', 'pg', 'kysely', 'undici'],
  'lib holds pure helpers; a data source or client goes in its own layer.',
  true,
);
const UP = {
  controllers: ban(
    [...ABOVE.controllers, '**/repositories/**', '**/clients/**', '**/datasource/**'],
    'Controllers call services only; nothing above them.',
  ),
  services: ban(ABOVE.services, 'Services never import the layers above them.'),
  repositories: ban(ABOVE.repositories, 'Repositories never import the layers above them.'),
  dataSources: ban(
    [...ABOVE.repositories, '**/repositories/**'],
    'Data sources never import the layers above them.',
  ),
  domain: ban(
    [...ABOVE.repositories, '**/lib/**'],
    'The domain imports no layer; ports live in the domain.',
  ),
  lib: ban(
    [...ABOVE.repositories, '**/repositories/**', '**/clients/**', '**/data/**'],
    'lib holds pure helpers and imports no layer.',
  ),
};

// Layers inside the api and worker (and any app built the same way).
const LAYERS = {
  routes: [
    ban(['**/services/**', '**/repositories/**'], 'Routes call controllers only.'),
    ban(['@relay/db', '@relay/clients'], 'Routes call controllers only.'),
  ],
  controllers: [
    ban(['fastify', '@fastify/*'], 'Controllers use fastify types only.', true),
    ban(
      ['@relay/engine', '@relay/contract'],
      'Controllers use engine and contract types only.',
      true,
    ),
    ban(['@relay/db', '@relay/clients'], 'Controllers call services only.'),
    UP.controllers,
  ],
  // The worker's controller role (CODING_STANDARDS §1.2): drives services handed in by the
  // composition root, and reaches no data source or client itself (D-191).
  runner: [
    ban(
      ['@relay/db', '@relay/clients', ...IO_CLIENTS],
      'The runner calls services; the composition root wires data sources and clients.',
    ),
    ban(
      ['**/services/**'],
      'The runner takes services as types; the composition root builds them.',
      true,
    ),
    ban(
      ['**/compose.js', '**/worker.js', '**/main.js'],
      'The composition root wires the runner, not the reverse.',
    ),
  ],
  services: [
    ban(['@relay/db'], 'Services take repository interfaces as types; main.ts wires them.', true),
    ban(
      ['fastify', '@fastify/*', 'pg', 'kysely', 'undici', '@relay/clients'],
      'Services reach I/O through ports and repositories.',
    ),
    UP.services,
  ],
  repositories: [
    ban(['fastify', '@fastify/*'], 'Repositories only reach Postgres.'),
    UP.repositories,
  ],
  // Outbound clients and file readers: data sources, the bottom layer.
  clients: [UP.dataSources],
  data: [UP.dataSources],
  domain: [UP.domain],
  // Pure helpers used inside one app (CODING_STANDARDS §1.4).
  lib: [UP.lib, LIB_IO],
};

// Files that broke a row above when it was added, each with the row it may still break and the
// audit finding that fixes it. The list only shrinks: a test fails once an entry is no longer
// needed, and another caps its length (REQ-650, D-1310).
export const LAYER_BASELINE = [
  { file: 'apps/api/src/lib/rate-limiter.ts', layer: 'lib', waive: [UP.lib, LIB_IO], fix: 'A1' },
  { file: 'apps/api/src/lib/catalog-files.ts', layer: 'lib', waive: [UP.lib], fix: 'A1' },
  { file: 'apps/api/src/lib/totp-vault.ts', layer: 'lib', waive: [LIB_IO], fix: 'A2' },
  { file: 'apps/api/src/lib/standard-webhooks.ts', layer: 'lib', waive: [LIB_IO], fix: 'A2' },
  { file: 'apps/api/src/lib/gateway-admin-client.ts', layer: 'lib', waive: [LIB_IO], fix: 'A2' },
  {
    file: 'apps/worker/src/services/step-service.ts',
    layer: 'services',
    waive: [UP.services],
    fix: 'A4',
  },
  ...[
    'apps/prism-lite/src/repositories/cache-repository.ts',
    'apps/prism-lite/src/repositories/capture-repository.ts',
    'apps/prism-lite/src/repositories/catalog-repository.ts',
    'apps/prism-lite/src/repositories/key-repository.ts',
    'apps/prism-lite/src/repositories/meter-repository.ts',
    'apps/prism-lite/src/repositories/request-repository.ts',
    'apps/trustdesk/src/repositories/desk-repository.ts',
    'apps/trustdesk/src/repositories/kb-repository.ts',
    'apps/trustdesk/src/repositories/policy-repository.ts',
    'apps/trustdesk/src/repositories/ticket-repository.ts',
    'apps/trustdesk/src/repositories/tool-repository.ts',
  ].map((file) => ({ file, layer: 'repositories', waive: [UP.repositories], fix: 'A5' })),
  ...[
    'apps/prism-lite/src/clients/upstream-client.ts',
    'apps/prism-lite/src/clients/upstream-stream.ts',
    'apps/trustdesk/src/clients/relay-auth-client.ts',
  ].map((file) => ({ file, layer: 'clients', waive: [UP.dataSources], fix: 'A5' })),
  ...['apps/prism-lite/src/domain/errors.ts', 'apps/trustdesk/src/domain/pii.ts'].map((file) => ({
    file,
    layer: 'domain',
    waive: [UP.domain],
    fix: 'A5',
  })),
];

// One row per workspace: the bans that apply to every file in its src.
const ROWS = {
  'apps/api': { bans: [], layered: true },
  // The simulator answers from fakes only, so nothing in it can dial out or touch a row (REQ-333).
  // The api and the CLI both run it (REQ-502).
  'packages/sandbox': {
    bans: [
      ban(
        ['@relay/db', '@relay/clients', ...IO_CLIENTS, ...IO],
        'The simulator uses the engine with fakes; it does no I/O.',
      ),
    ],
    layered: false,
  },
  'apps/worker': {
    bans: [ban(['@relay/nl-compiler'], 'The compiler is an api route only.')],
    layered: true,
  },
  'apps/mcp-server': {
    bans: [
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients', 'fastify', '@fastify/*'],
        'The MCP server only talks to the public api (addons.md §4).',
      ),
    ],
    layered: false,
  },
  'apps/prism-lite': {
    bans: [
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients'],
        'Prism-lite stands alone (addons.md §3).',
      ),
    ],
    layered: true,
  },
  'apps/trustdesk': {
    bans: [
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients'],
        'TrustDesk talks to Relay over HTTP only (addons.md §5).',
      ),
    ],
    layered: true,
  },
  'apps/console': {
    bans: [
      ban(['@relay/contract'], 'The console imports contract types only.', true),
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients'],
        'The console talks to the api over HTTP.',
      ),
      ban(NODE_BUILTINS, 'The console runs in the browser.'),
      ANIMATION_LIBS,
      MOTION_HYBRID,
      MOTION_REACT,
      MOTION_DIRECT,
    ],
    layered: false,
  },
  'packages/engine': {
    bans: [NO_ADAPTERS, ban([...IO_CLIENTS, ...IO], 'The engine does no I/O.')],
    layered: false,
  },
  'packages/db': {
    bans: [
      ban(
        ['@relay/clients', 'fastify', '@fastify/*', '**/services/**'],
        'Repositories only reach Postgres.',
      ),
    ],
    layered: false,
  },
  'packages/clients': {
    bans: [
      ban(
        ['@relay/db', 'fastify', '@fastify/*', '**/services/**'],
        'Clients only make outbound calls.',
      ),
    ],
    layered: false,
  },
  'packages/contract': {
    bans: [
      ban(
        ['@relay/engine', '@relay/db', '@relay/clients', ...IO_CLIENTS, ...NODE_BUILTINS],
        'The contract is schemas only; the console bundles it.',
      ),
    ],
    layered: false,
  },
  'packages/nl-compiler': {
    bans: [
      ban(
        ['@relay/db', '@relay/clients', 'fastify', '@fastify/*'],
        'The compiler uses the engine only.',
      ),
    ],
    layered: false,
  },
  'packages/openapi-import': {
    bans: [
      ban(
        ['@relay/db', '@relay/clients', ...IO_CLIENTS, ...IO],
        'The importer reads spec text it is handed; fetching goes through the api SSRF guard.',
      ),
    ],
    layered: false,
  },
};

function boundaryBlocks() {
  const imports = (patterns) => ({
    '@typescript-eslint/no-restricted-imports': ['error', { patterns }],
  });
  const syntax = (...extra) => ({
    'no-restricted-syntax': ['error', SQL_RAW, DYNAMIC_IMPORT, ...extra],
  });
  const blocks = [
    {
      files: ['**/src/**/*.{ts,tsx}'],
      rules: { ...syntax(...PROCESS_ENV), ...imports([...BASE, NO_NL]) },
    },
    // Only an app's config.ts reads env; a package never does.
    { files: ['apps/*/src/config.ts'], rules: syntax() },
    // The console may lazy-load routes; its import ban covers the bundler's static graph.
    {
      files: ['apps/console/src/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-syntax': ['error', SQL_RAW, ...PROCESS_ENV, ...INNER_HTML, ...POP_LAYOUT],
      },
    },
  ];
  for (const [dir, row] of Object.entries(ROWS)) {
    blocks.push({
      files: [`${dir}/src/**/*.{ts,tsx}`],
      rules: imports([...BASE, NO_NL, ...row.bans]),
    });
    if (!row.layered) continue;
    for (const [layer, bans] of Object.entries(LAYERS)) {
      blocks.push({
        files: [`${dir}/src/${layer}/**/*.{ts,tsx}`],
        rules: imports([...BASE, NO_NL, ...row.bans, ...bans]),
      });
    }
  }
  blocks.push({
    files: ['packages/db/src/datasource/**/*.{ts,tsx}'],
    rules: imports([
      ...BASE,
      NO_NL,
      ...ROWS['packages/db'].bans,
      ban(
        ['@relay/db', '**/adapters/**', '**/repositories/**'],
        'Database connections and transactions are shared by repositories and adapters.',
      ),
      {
        regex: '^(?:\\.\\./)+index\\.js$',
        message: 'Import database connection helpers directly to avoid a cycle through the barrel.',
      },
    ]),
  });
  // src/motion is where tiers 1 and 2 are wrapped (REQ-356).
  blocks.push({
    files: ['apps/console/src/motion/**/*.{ts,tsx}'],
    rules: imports([
      ...BASE,
      NO_NL,
      ...ROWS['apps/console'].bans.filter((b) => b !== MOTION_DIRECT),
    ]),
  });
  // Tier 3 of the motion library lives in the lazy builder and graph chunk (ADR-0005).
  blocks.push({
    files: ['apps/console/src/{builder,graph}/**/*.{ts,tsx}'],
    rules: imports([
      ...BASE,
      NO_NL,
      ...ROWS['apps/console'].bans.filter((b) => b !== MOTION_REACT),
    ]),
  });
  // The composition root sees every layer, and only the api's compile files and main.ts see
  // the compiler (CODING_STANDARDS §4).
  for (const [dir, row] of Object.entries(ROWS)) {
    if (!dir.startsWith('apps/') || dir === 'apps/console') continue;
    const nl = dir === 'apps/api' ? [] : [NO_NL];
    blocks.push({ files: [`${dir}/src/main.ts`], rules: imports([...BASE, ...nl, ...row.bans]) });
  }
  blocks.push(
    ...Object.entries(LAYERS).map(([layer, bans]) => ({
      files: [`apps/api/src/${layer}/compile-*.ts`],
      rules: imports([...BASE, ...bans]),
    })),
  );
  for (const entry of LAYER_BASELINE) {
    const app = Object.keys(ROWS).find((dir) => entry.file.startsWith(`${dir}/`));
    if (app === undefined) throw new Error(`LAYER_BASELINE: no row for ${entry.file}`);
    const kept = LAYERS[entry.layer].filter((b) => !entry.waive.includes(b));
    const domain = entry.layer === 'domain' ? [NO_ADAPTERS] : [];
    blocks.push({
      files: [entry.file],
      rules: imports([...BASE, NO_NL, ...ROWS[app].bans, ...kept, ...domain]),
    });
  }
  // Each import block also has a version for nested domain files so a later layer block
  // preserves the domain ban when it replaces the previous rule's options.
  return blocks.flatMap((block) => {
    const restriction = block.rules['@typescript-eslint/no-restricted-imports'];
    if (restriction === undefined) return [block];
    const patterns = restriction[1].patterns;
    if (patterns.includes(NO_ADAPTERS)) return [block];
    return [
      block,
      {
        files: block.files.map((file) => [file, '**/src/**/domain/**/*.{ts,tsx}']),
        rules: imports([...patterns, NO_ADAPTERS]),
      },
    ];
  });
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
      // Generated by openapi-typescript from the committed production document (REQ-228).
      'packages/sdk/src/generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: {
          allowDefaultProject: ['*.config.js', 'scripts/*.mjs', 'scripts/*.d.mts'],
          // One per script with typed exports; the default of 8 was reached with REQ-593.
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 16,
        },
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
        // A default doesn't count, so a new variant fails lint until it's handled (CODING_STANDARDS §5).
        { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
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
  {
    // The gateway's ops console script runs in the browser (REQ-531).
    files: ['apps/prism-lite/console/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
);

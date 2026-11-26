<!-- doc: vetted 2026-11-26 -->
# ADR-0001: Scaffolding conventions

- **Status:** Accepted
- **Date:** 2026-11-26

## Context
The workspace scaffolding (M0) sets choices that every later import, build and test depends on. The design left them open. CODING_STANDARDS already imports `packages/contract` from routes and the console, and puts outbound HTTP in `packages/clients`, but neither package was in the layout or the plan. The base tsconfig uses `NodeNext`, and CODING_STANDARDS says ESM only, but nothing said how packages consume each other or how tests select unit, integration and e2e files.

## Decision
1. **Modules.** Every `package.json` has `"type": "module"`. Code is ESM only, compiled with `module` and `moduleResolution` set to `NodeNext` (`tsconfig.base.json`). Relative imports carry the `.js` extension.
2. **Names.** Each workspace is `@relay/<dir>`: `@relay/api`, `@relay/worker`, `@relay/console`, `@relay/engine`, `@relay/db`, `@relay/contract` and `@relay/clients`. Workspace dependencies use `workspace:*`. Apps are `private`.
3. **New packages.** `packages/contract` holds the Zod schemas for every request and response body Relay owns, plus the error shape. The api validates with them and generates OpenAPI from them. The console imports their types (SAD 5.4); whether it also parses responses at runtime is still open (SAD section 17, console response validation). `packages/clients` holds outbound HTTP: the mock world client and `OpenAiCompatibleProvider`, on undici with `AbortSignal.timeout`, implementing engine ports. `packages/engine` stays free of I/O.
4. **How packages consume each other.** Each library's `exports` has two conditions:
   - `"@relay/source"` points at `./src/index.ts`. Vitest (`resolve.conditions`), tsx (`--conditions=@relay/source`) and TypeScript (`customConditions`) use it, so dev, tests and typecheck read source with no build step.
   - `"default"` points at `./dist/index.js`, with `types` at `./dist/index.d.ts`. Plain `node` uses it in the image.

   No deep imports: only what `exports` lists.
5. **Build.** TypeScript project references, with each package `composite`. `pnpm build` runs `tsc -b`, then `vite build` for the console. `pnpm typecheck` runs `tsc -b` over the root solution `tsconfig.json`, which also refreshes `dist` incrementally. No bundler for Node code.
6. **Tests.** There's one root `vitest.config.ts` with a project per workspace. Files are selected by suffix:
   - unit is `*.test.ts` or `*.test.tsx` under `test/unit` or `test/component`
   - integration is `*.int.test.ts`
   - e2e is `*.e2e.test.ts`, under `test/e2e` (cross-app) or a package's `test/e2e`

   `pnpm test` runs all of them. `pnpm test:unit`, `pnpm test:int` and `pnpm test:e2e` run one level. `pnpm test:graded` runs everything except the add-on REQs (PLAYBOOK, graded suite).
7. **Lint and format.** `eslint.config.js` at the root (flat config: `@eslint/js`, `typescript-eslint` strict type-checked, the import-boundary rules from CODING_STANDARDS §4, and `react-hooks` for the console). `.prettierrc.json` follows `.editorconfig`.
8. **Runtime.** Node is the exact version in `.node-version` and PROJECT_PROFILE (D-038). pnpm comes from `packageManager` through `corepack enable`.
9. **Root scripts.** One command each:
   - `pnpm run setup` installs, starts compose, migrates and seeds (always with `run`: `pnpm setup` is a built-in pnpm command)
   - `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` do what they say
   - `pnpm ci:local` is the merge gate (D-041)

## Alternatives
| Option | Why not |
|---|---|
| CommonJS, or mixed modules | CODING_STANDARDS says ESM only, and current Fastify, Vitest and Vite all default to it |
| Packages export only `dist` | Every test run and typecheck would need a build first, and a stale `dist` hides changes |
| Packages export only `src` | The production image would need tsx or a loader at runtime |
| tsconfig `paths` aliases | Duplicates `exports`, and Node ignores `paths` at runtime |
| tsup or esbuild for Node code | One more tool; `tsc -b` already emits ESM with declarations |
| A Vitest config per package | Three test levels across seven workspaces would repeat the same config seven times |
| Outbound clients inside each app (`src/clients/`) | The api and worker both call the mock world and the AI provider, so the code would be copied |
| Hand-written console types | They drift from the api silently |

## Consequences
- The scaffolding task can start without guessing. Each choice above has an obvious file to check against.
- The custom condition must be set in three places: Vitest, tsx and tsconfig. If one is missing, imports silently resolve to `dist`, and they fail if it hasn't been built. A smoke test in the scaffolding PR imports each library from a test with no `dist` present.
- `packages/contract` is a dependency of both the api and the console, so a breaking schema change shows up in both typechecks.
- The project layout gains `packages/contract` and `packages/clients`.

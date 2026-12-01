<!-- doc: vetted 2026-12-01 -->
# ADR-0004: No-code builder: visual and form-first, metadata in sidecars, server-side truth

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
v1 authors workflows as JSON: `POST /workflows` takes the pack definition and publish validates it. v2 makes the builder the main way to author (PLAN-v2 G7b, decision D11 moved it to never-cut), for people who don't read JSON. Several facts constrain how:

- **The definition shape is fixed by the pack.** `nodeSchema` and the definition are `z.strictObject` (`packages/engine/src/definition/definition.ts`), so an unknown key is refused at create, and an unknown param fails publish with `unknown_param`. Graded tests, `smoke_test.py` and the seeds depend on that shape. Positions, labels or notes can't go into the definition.
- **The snapshot is what runs.** A run executes the definition frozen at trigger time (REQ-220). Anything that changes execution has to be in it, and anything only the editor needs must stay out of it, or old runs would show new labels and a label change would make a new version.
- **The console runs under `default-src 'self'`** (REQ-083, REQ-203a/b). Ajv compiles schemas with `new Function`, so it can't run in the console. No `<style>` element or `style` attribute may appear at runtime. React Flow positions nodes through React's `style` prop, which React DOM applies as CSSOM property writes (`el.style.transform = …`); CSP does not block those.
- **Graded must not move.** Under `RELAY_PROFILE=graded` the route set and `openapi.json` stay v1's (D-316), and nothing new may write to `runs`, `jobs`, `steps`, `approvals` or the mock world ledger.
- **One validator.** Publish's `validateDefinition` and the lint module (REQ-573) already live in `packages/engine`. A second copy in the console would drift from them.
- **Budgets.** The console's first load is capped at 200 KB gzipped, with a separate lazy builder group of 200 KB (REQ-244, D-393).

## Decision
The builder is a visual, form-first editor over the unchanged pack definition. Everything the editor adds lives in sidecar tables keyed by node id, the server is the only validator, testing runs in a pure in-process simulator, and the canvas follows a CSP plan that allows CSSOM geometry writes and bans style markup.

1. **Authoring surface.** A canvas (REQ-315) with a Steps list that does every operation without dragging (REQ-317), and a form panel generated from the catalog (REQ-318). The JSON textarea from REQ-255's first step becomes a hidden per-user Developer view (REQ-324), not the default editor. This replaces the plan's earlier order, where the JSON editor came first and the canvas later.
2. **Definition untouched, metadata in sidecars.**
   - `workflow_ui` (REQ-313): positions, step names, descriptions, branch labels, notes, groups, viewport and the "Ask AI" composer's parts, keyed by node id, one row for the draft and one frozen per version at publish.
   - `workflow_builder_drafts` (REQ-314): the autosave target, a definition plus ui with a revision for `If-Match`. It is never read by the worker or the hooks, and never writes `workflows.definition` or `status` until an explicit commit, which goes through the existing create and update service with the same validation and the same D-024 rule.
   - `workflow_samples` (REQ-334): trigger samples and test-only pinned outputs, with their own TTL and a personal-data flag; the worker never reads it.
   - Unknown node ids in a sidecar are ignored on read, so a hand-edited definition never breaks the canvas. Renaming a node id updates the definition and the sidecar in one transaction. Run snapshots never include a sidecar. `POST /workflows` keeps refusing any extra key, and a pinning test says so.
3. **Server-side truth, no schema engine in the console.**
   - `GET /catalog` (REQ-311) adds a JSON Schema per node type derived from the pack catalog's `params` and `output` and a UI overlay owned by the api (plain names, icons, help text). The pack catalog it already returns stays byte for byte.
   - `POST /workflows/validate` (REQ-312) keeps publish's `errors` and `warnings` exactly and adds `node_id`, `field`, `path_node_ids` and more `lint` codes. Publish never runs lint.
   - The console's own checks are plain TypeScript (required fields, enums, dangling edges, duplicate ids) for instant feedback. The server's answer wins.
4. **Testing is a simulator, not a run.** `POST /sandbox/simulate` (REQ-333) runs the engine's own parse, validate, planner, template resolver, AI executor (Ajv and one repair) and `gateAllows` in the api process, with ports built as fakes: a recording side-effect client, a schema-synthesising AI fake, a virtual clock and in-memory gates. It writes no rows and makes no network call. Its idempotency keys are `sim:<step_seq>` (run id `sim`, D-536), which can't match a real run's `{run_id}:{step_seq}`. It needs zero changes to engine source; if it ever needs one, that change is GR. The REQ-339 parity and isolation suite runs in `gate:graded`.
5. **Profiles.** The builder's routes (catalog, validate, builder, drafts, samples, templates) exist only under `production`, like REQ-222's, so graded keeps v1's routes. The simulator is the one exception: George's decision D-S makes it an unflagged additive route in every profile, so `relay test` and template checks work against the default compose. Graded's `openapi.json` gains that one route when REQ-333 lands, and nothing else.
6. **CSP plan for the canvas.**
   - Allowed: CSSOM property writes from React's `style` prop for numeric geometry only (node `transform`, edge label position, minimap viewport), in files under `apps/console/src/builder/`. React Flow's own stylesheet is imported as a static file Vite emits.
   - Banned everywhere, builder included: `style="…"` in served HTML, `setAttribute('style', …)`, `.style.cssText`, `style.setProperty` for custom properties, a created `<style>` element, `insertRule` on a document sheet, `eval` and `new Function`, blob workers.
   - The console build test keeps banning the `style` prop outside `src/builder/`, and REQ-249 adds the builder's allowlist with its file list. The REQ-203b browser check opens the builder, drags and tidies nodes and runs a simulation with motion on, and fails on any `securitypolicyviolation`.
   - If layout ever needs a worker, it is a Vite-emitted same-origin module worker, which `worker-src` allows through `'self'`.
7. **Bundle.** React Flow, dagre and builder code load as the lazy builder chunk group of REQ-244 (dependencies approved in batch D-B, versions pinned when REQ-249 adds them). Gallery thumbnails are SVG files made at build time, so the gallery doesn't load React Flow until a preview opens.

## Alternatives
| Option | Why not |
|---|---|
| Keep JSON as the main editor, canvas read-only | v2's audience doesn't read JSON, and D11 makes the builder never-cut. JSON stays one toggle away for developers. |
| Store positions and labels inside the definition (extra keys, or a `ui` key per node) | The strict schema and `unknown_param` refuse it, and loosening them changes the pack contract and graded behaviour. A layout change would also become a new published version and leak into run snapshots. |
| A `ui` column on `workflows` instead of a sidecar table | No per-version history for the version diff (REQ-325), and every autosave would write the row hooks and triggers read. |
| Validate in the browser with Ajv or a JSON Schema form library | Ajv compiles with `new Function`, which the CSP forbids; rjsf and similar pull in Ajv. A second validator would also drift from publish. |
| Test with a `sandbox` flag on real runs | Rows would land in the run tables, lists, stats, the approvals inbox and the claim path (GR), and one wiring mistake could send a real call. "sandbox" can't be a run status. |
| Separate sandbox tables and worker | Duplicates the worker and the claim, and still risks real calls; the simulator gets the same engine code with less to keep in sync. |
| Simulator only behind a flag in graded | Every v2 flag is off in graded, so the default compose would have a builder that can't test. D-S chose an unflagged route guarded by the parity suite. |
| Canvas with `'unsafe-inline'` in `style-src` | Weakens the CSP for the whole console to save an allowlist. CSSOM writes need no relaxation. |

## Consequences
- The pack definition, publish, the worker and graded behaviour don't change. The builder's tables are new, and none of them is read by the claim or the run path.
- Validation in the builder needs the api. The console's own checks are hints, and publish's answer is the one that counts.
- Two places hold a workflow's editor state (sidecar and draft), so id renames and commits must be one transaction, and REQ-313 and REQ-314 test it.
- Samples may hold personal data. They get their own TTL now and join retention and erasure by subject when REQ-267 covers them.
- The `style` prop rule gets one scoped exception, which the build test must keep narrow; a new use outside `src/builder/` fails the build.
- The simulator is not durable and makes no claim to be: the UI calls it "Simulation", and kill and resume proofs keep using real runs.
- The graded `openapi.json` changes once, when the simulator route lands.

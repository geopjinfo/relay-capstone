<!-- doc: vetted 2026-12-08 -->
# Published real-model results

Each page here is one real-model eval run, generated from its run file in `runs/` by `pnpm eval:publish` (REQ-550). Don't edit a page by hand: a test compares every page with what its run file renders, and fails a page that drops a record field.

A run file records what a reader needs to trust or repeat the numbers: the pinned model slug and OpenRouter provider pin (D9), the reasoning effort sent (`AI_REASONING_EFFORT`, null when none), temperature 0, the date and commit, a SHA-256 per prompt, the dataset and held-out SHA-256, three repeats, the cost, and every miss. Real-model spend is capped at $10 per release across its runs (D-AO6).

## Publishing a TrustDesk run

TrustDesk runs are published from `pnpm eval:real` (below). Its stack reads the reasoning effort from the worker container and each report records it as `reasoning_effort`; `eval:publish` refuses TrustDesk reports without it, with repeats that disagree, or with an effort other than the shell's `AI_REASONING_EFFORT` (D-1920). A by-hand `pnpm eval:trustdesk` run is still useful for a look, but its report can't be published.

1. From a clean checkout of the commit you mean to publish, run `pnpm eval:real --only trustdesk`.
2. Read the spend for the three runs from the provider's dashboard (OpenRouter's activity page, or the vendor's usage page). The eval stack's cost ledger is not the record.
3. Run the `eval:publish --suite trustdesk` command it prints, which exports the worker's `AI_MODEL`, `AI_BASE_URL`, `AI_PROVIDER_ROUTING` and `AI_REASONING_EFFORT`, with the spend filled in.
4. Commit the new run file and page.

## Running everything on the pinned model

`pnpm eval:real` runs the NL compiler eval with the question prompt three times, E-010's plain pack run once (`nl-pack`), the TrustDesk eval three times, E-011's triage injection corpus once (`triage`) and the routing eval once, on the model pinned in `examples/evals/pinned-model.ts` (D-1780, D-1777). Export `OPENROUTER_API_KEY` (or `OPENAI_API_KEY` to call OpenAI directly) and run it from a clean checkout; without a key it skips and exits 0. The pin is `gpt-6-luna` with `reasoning_effort: none` (D-1910); through OpenRouter it is `openai/gpt-6-luna` with the D9 provider pin (`only: ["openai"]`, no fallbacks, no data collection), and the machine must reach `openrouter.ai` on 443; when both keys are set OpenRouter wins (D-1778). A host whose containers reach the internet only through a proxy names a compose file outside the repo in `RELAY_EVAL_COMPOSE_EXTRA`; the eval stack adds it after its own override (D-1891). It writes the reports and `summary.json` to a temporary directory (or `--out-dir`, outside the repo) and prints the `eval:publish` commands for the NL and TrustDesk reports. For the TrustDesk eval it brings up its own stack (compose project `relay-eval`, on the dev stack's host ports, so stop that first) and removes it with its volumes afterwards; `--keep-stack` leaves it up for a look (`docker compose -p relay-eval logs worker`; remove it with `docker compose -p relay-eval down -v`), and `--no-build` reuses built images. Ctrl-C takes the stack down too. The stack comes up first and also seeds the pack's demo workflows, so the triage corpus has `wf_support_triage`. `--only nl,nl-pack,routing` skips it. `pnpm eval:real --mock` dry-runs every step without a key on the pack's mock model (the stack is then needed for the NL steps too); it proves the wiring, not the scores, and never offers to publish. The by-hand NL steps below still work.

## Publishing an NL compiler run

1. From a clean checkout of the commit you mean to publish, export `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_REASONING_EFFORT` (`none` for the current pin) and, on OpenRouter, `AI_PROVIDER_ROUTING`.
2. Run `pnpm eval:nl --out <dir>/r1.json` three times, to `r1.json`, `r2.json` and `r3.json`, outside the repo. Each run needs every suite, which is the default.
3. Read the spend from the provider's dashboard.
4. In the same shell, run `pnpm eval:publish --suite nl --release <tag> --cost-usd <spend> <dir>/r1.json <dir>/r2.json <dir>/r3.json`.
5. Commit the new run file and page.

On top of the checks below, it refuses reports that skipped a suite, ran on a held-out set other than the sealed one, on a compiler prompt or case files other than this checkout's, or on a model, endpoint or provider pin other than the shell exports. The dataset hash is `sha256sum pack/data/nl_eval.jsonl examples/nl-eval/adversarial.jsonl | sha256sum`.

It refuses uncommitted changes, reports from different data or prompts or whose case scores don't add up to their totals, a mock, local or swapped model, a floating alias, a missing pin on OpenRouter, a release that isn't a tag such as `v2.0.0`, and spend past the cap. Any refusal exits 2 and writes nothing; 0 means both files were written.

<!-- doc: vetted 2026-12-07 -->
# Published real-model results

Each page here is one real-model eval run, generated from its run file in `runs/` by `pnpm eval:publish` (REQ-550). Don't edit a page by hand: a test compares every page with what its run file renders, and fails a page that drops a record field.

A run file records what a reader needs to trust or repeat the numbers: the pinned model slug and OpenRouter provider pin (D9), temperature 0, the date and commit, a SHA-256 per prompt, the dataset and held-out SHA-256, three repeats, the cost, and every miss. Real-model spend is capped at $10 per release across its runs (D-AO6).

## Publishing a TrustDesk run

1. Start Relay on the real model and TrustDesk, as in [examples/support-triage/README.md](../../examples/support-triage/README.md#real-model-eval), from a clean checkout of the commit you mean to publish.
2. Run `pnpm eval:trustdesk --out <dir>/r1.json` three times, to `r1.json`, `r2.json` and `r3.json`, outside the repo.
3. Read the spend for the three runs (the provider's dashboard, or `GET /stats/ai-spend` with `RELAY_COST_LEDGER` on).
4. With the worker's `AI_MODEL`, `AI_BASE_URL` and `AI_PROVIDER_ROUTING` exported, run `pnpm eval:publish --suite trustdesk --release <release> --cost-usd <spend> <dir>/r1.json <dir>/r2.json <dir>/r3.json`.
5. Commit the new run file and page.

It refuses uncommitted changes, reports from different data or prompts, a mock or swapped model, a floating alias, a missing pin on OpenRouter, and spend past the cap. Exit 0 written, 2 refused.

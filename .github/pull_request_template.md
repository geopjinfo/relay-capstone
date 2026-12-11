## What and why
<!-- One or two sentences. -->

## Requirements
<!-- REQ ids this PR covers, e.g. REQ-009 -->

## How it was tested
<!-- Commands run and results, e.g. `pnpm vitest run <files>` 142 passed, plus lint, typecheck and docs:check. Drill output when the change touches lease, claim, fence or checkpoint code. -->

Size: <!-- hand-written lines changed, leaving out generated files (OpenAPI, SDK, screenshots, proof data); a stacked PR counts against the PR it sits on -->

## Review
- [ ] Correctness and edge cases
- [ ] Error paths fail loudly
- [ ] Security: untrusted input validated, no secrets in code or logs
- [ ] Tests cite REQ ids, one per acceptance criterion
- [ ] Docs and `CHANGELOG.md` [Unreleased] updated
- [ ] Hygiene: `scripts/hygiene-check.sh` passes
- [ ] A new production dependency has a refreshed `THIRD_PARTY_NOTICES.md` (`pnpm notices`)
- [ ] Docs: each new or changed doc was reviewed (PLAYBOOK "Docs: draft to repo"), carries the vetted header with the review date, and is on `scripts/commit-allowlist.txt`
- [ ] Reviewed: <!-- self-review, or who did the cold review and the blocker count -->

## ci:local output
<!-- Paste the results table from `pnpm ci:local`, or write "run by the merge gate" when the batch gate runs it. -->

## Decisions
<!-- D-numbers added or "none" -->

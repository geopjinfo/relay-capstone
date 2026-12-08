<!-- doc: vetted 2026-12-08 -->

# Relay workflows kept in Git

This repository holds one Relay workflow, `relay/workflows/wf_demo_expense.json`, and its test cases in `relay/tests/wf_demo_expense/`. Changes go through pull requests:

- Each pull request that touches `relay/` gets one comment from the `relay-preview` check: what the changed workflow now does, in words and as a diff, whether Relay would accept it, and the simulated path of every test case. It needs no Relay server and no secret.
- Merging to `main` deploys the changed workflow to Relay, and the version it publishes records the commit and the pull request that merged it.

## Set up

1. Add the repository variable `RELAY_API_URL` (the Relay api's https address) and the secret `RELAY_API_KEY` (a key scoped to `workflows:read`, `workflows:write` and `workflows:publish`). The api needs `RELAY_GIT_WORKFLOWS=true`.
2. Allow GitHub Actions to run, with the default read-only token. The comment workflow asks for `pull-requests: write` itself.

## Try it

Open a pull request that edits the workflow, for example the limit in `is_large`, and add a test case for the new behaviour. The preview comment shows the edit and the test results. Merge it, then open the workflow's versions in Relay: the new one names this commit and pull request.

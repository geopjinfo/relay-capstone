<!-- doc: vetted 2026-12-01 -->
# Contributing to Relay

Thanks for looking. Relay is a portfolio project, so issues and small pull requests are welcome, and larger changes are best raised as an issue first.

## Licence of contributions

Relay is licensed under the Apache License, Version 2.0 (see `LICENSE` and `NOTICE`). Section 5 of that licence applies to every contribution: unless you explicitly say otherwise when you submit it, what you submit is licensed under the same terms, with no further conditions.

`pack/` is third-party course material that Relay does not license (see `NOTICE`). Don't change it; a pull request that edits `pack/` is refused by the hygiene check.

## Sign your commits off (DCO)

Every commit carries a `Signed-off-by` line, which certifies the [Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under the project's licence, and that you understand the contribution and your sign-off are public and kept.

```sh
git commit -s -m "Add the thing"
# appends: Signed-off-by: Your Name <you@example.com>
```

The name and address must be your real ones and match the commit's author. To sign off commits you already made on your branch, run `git rebase --signoff main`. There is no CLA.

## Licence headers

Source files carry no per-file licence header. The licence is declared once, in `LICENSE`, `NOTICE` and the `license` field of the root and CLI `package.json` (SPDX `Apache-2.0`). A file copied from another project keeps its original header and notice, and the change that adds it lists the file in `NOTICE`.

## Dependencies

A new production dependency must be under a licence Apache-2.0 can ship beside: 0BSD, Apache-2.0, BlueOak-1.0.0, BSD-2-Clause, BSD-3-Clause, CC0-1.0, ISC, MIT, OFL-1.1 (meant for fonts; a reviewer checks any new use) or Unlicense, or an SPDX `OR` / `AND` expression of them. After installing it, run `pnpm notices` and commit the regenerated `THIRD_PARTY_NOTICES.md`; `pnpm notices` refuses any other licence by name, platform-specific binaries included, and a unit test fails while the file is stale.

## Before you open a pull request

- Read `docs/CODING_STANDARDS.md` and `docs/PLAYBOOK.md`.
- Tests cite the requirement they prove (`REQ-123: ...`); add a test for each new acceptance criterion.
- Run `pnpm ci:local` and paste its results table into the pull request template.
- Update `CHANGELOG.md` under `[Unreleased]`, and any doc your change makes wrong.

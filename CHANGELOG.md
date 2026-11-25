# Changelog

All notable changes are listed here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [SemVer](https://semver.org/).

## [Unreleased]

### Added
- Engine hardening in the design docs: one fenced transaction per checkpoint, due-only claims, resume of the open step row, persisted retries with transient and permanent error classes, cooperative cancel at the fence, snapshot and template checks, revised metric names, Prism-lite single-pass routing and micro-dollar reservations, and triage corpus expectations (REQ-051 to REQ-064, REQ-117, REQ-128, REQ-129), with the open proposals listed in SAD section 17.
- Requirements traceability matrix (`docs/traceability.md`) and new requirements in `specs/requirements.md`: console screens and behaviour (REQ-028 to REQ-042, REQ-048, REQ-049), cancel, run history API, secret redaction, health, API docs and request id correlation (REQ-043 to REQ-047, REQ-050), and add-on detail for the triage corpus, NL compiler and Prism-lite (REQ-105 to REQ-107, REQ-111 to REQ-116, REQ-121 to REQ-127).
- Coding standards (`docs/CODING_STANDARDS.md`): layering from routes to data sources, dependency rules and planned lint enforcement, directory layout per app and package, design principles and patterns, errors, validation, async, database, config, logging, frontend and test rules.
- Software architecture document (`docs/architecture/SAD.md`, add-ons in `docs/architecture/addons.md`): planned containers, console, engine modules, data model, run state machine, crash-window flows, failure modes, security, observability and the full dependency list with gaps.
- Engineering playbook (`docs/PLAYBOOK.md`): task lifecycle, review rules, testing and durability drills, engine and database rules, Definition of Done.
- Repository skeleton: profile, specs, decision log, changelog, CI and hygiene check.

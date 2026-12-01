<!-- doc: vetted 2026-12-01 -->
# ADR-0003: Brand direction C "Instrument", and the name stays Relay

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
v1 had no brand. The console used browser-default blue links, one blue button and system fonts, and status chips were tinted text with no icon. v2 adds about fifty screens, a no-code builder, a Simple view for people who never read JSON, and a landing page. All of them need one look, one voice and one set of claims that engineering can back.

Three visual directions were worked up to token level, every text and chip pair computed against WCAG 2.x: A "Ledger" (petrol on warm paper, serif display), B "Baton" (magenta and cyan, rounded, springy) and C "Instrument" (ink and one ultraviolet accent, hairlines, monospace labels). The brand study recommended A because it sat in open space between the warm no-code tools and the dark developer tools. The motion study (section 5 of its file) proposed its own three themes ("Daylight", "Night Shift", "Signal Paper") before the brand study existed.

The name was checked too. The strongest collision was Relay.app, an AI workflow product with human approvals sold to the same audience, plus two pending US trademark filings for RELAY in workflow software. Relay.app shut down in September 2026. Relay is a portfolio showcase under Apache-2.0, not a product sold under the name.

George chose direction C on 2026-11-28 and decided the name stays "Relay" permanently, with no qualifier.

## Decision
Relay uses brand direction C "Instrument" everywhere the product has a face: console, builder, landing page, README art and docs. The name is "Relay", written that way, with no rename or suffix. This ADR supersedes the brand study's recommendation of A and section 5 of the motion study; the motion rules themselves are decided in ADR-0005.

**Look.** Ink primary (`#16171a` light, `#f9fafc` dark) on white or near-black, graphite neutrals, and one accent, ultraviolet (`#7a4ecf` light, `#b9a1fe` dark), kept for focus, selection, links, the logo and the run trace. Status colour is the only other colour on screen. IBM Plex Sans for the UI and IBM Plex Mono for ids, JSON, durations and counts. 2 px radius (4 px for dialogs), 1 px hairline borders instead of shadows, and a 16 px dotted grid behind graphs. Light is designed first and dark is complete. The token values are the brand tables, checked in `styles.test.ts` (REQ-240, REQ-301).

**Promise.** "Every run finishes, and you can show how." Each part maps to a product fact, so the copy never claims more than the engine does:

| Promise part | Product fact | Where the user sees it |
|---|---|---|
| finishes | durable checkpoints, resume after a crash, retries | run timeline: "Resumed after restart at step 3" |
| without repeating | idempotency key `{run_id}:{step_seq}`, effectively once | step inspector: the key, and "Sent once" only when the target honours it |
| you decide | approval gates that record who, when and what they saw | approval card |
| the AI stays in bounds | enum outputs, schema check, one repair attempt | AI step: "Chose `escalate` from 3 allowed options" |
| you can show how | full run trace and export | trace download, run link |

**Personality.** Steady (calm under failure, leads with what is safe and what is next), Accountable (names who, what and when, admits limits), Plain-spoken (step, run, approval, retry; developer terms only in the developer layer) and Exact (numbers, names and times, never "some" or "several").

**Claims.**

| May say | May not say |
|---|---|
| effectively once | exactly-once |
| picks up where it stopped | never fails, 100% reliable |
| won't send the same step twice (only for steps whose target honours the key) | zero downtime |
| every approval is recorded | the AI is always right |
| the AI can only choose from options you set | invincible, magic, seamless |

The copy catalogue (REQ-307) holds the voice rules and a CI check that fails on the forbidden list, on "Oops", on exclamation marks and on the product saying "we".

**Simple-view mitigations.** C is the most technical of the three directions and the least approachable for the ops managers who come first. The Simple view (REQ-359) offsets that:
- no UPPERCASE mono labels, ids, raw JSON, codes or dotted grid; those sit behind "Technical details" or appear in the Developer view only;
- sentence-case sans captions and plain status words (Waiting for approval, Retrying in 30 s);
- a friendlier illustration set showing recognisable outcomes beside the schematic one (REQ-306);
- empty states that teach one concept and offer one action (REQ-366).

## Alternatives
| Option | Why not |
|---|---|
| A "Ledger" (the study's recommendation) | Calm and easy to keep accessible, but the serif display and warm paper read as a document tool. George preferred C's precision for a showcase whose headline is durability and traces. |
| B "Baton" | Magenta primary sits near n8n's pink, primary and danger differ by hue alone, and spring overshoot fights "steady". |
| The motion study's "Daylight" / "Night Shift" themes | Written before the brand study, with no full token or contrast tables; replaced by C's tables. |
| Rename (Holdfast, Countersign) or a qualifier ("Relay Engine") | The main collision has shut down, the project is not sold under the name, and a qualifier wouldn't separate a same-category product anyway. |

## Consequences
- One accent means ultraviolet must stay rare. Step categories in the builder get muted hue pairs of their own (REQ-510) rather than borrowing it.
- Mono labels and hairline grids make the Developer view dense; every screen has to be checked in the Simple view as well (G7a exit check).
- The brand study suggested Tabler icons for C. Relay uses Lucide at stroke 1.5 instead (decision D-I), already a dependency, so one icon set covers every screen (REQ-304).
- The brand study's focus ring is 2 px. The console keeps the 3 px ring that REQ-084 already tests, which is stricter, with the same 2 px offset (REQ-303).
- Any new claim in UI text, templates, README or the landing page has to pass the claims check, and a claim the engine can't prove is a bug.

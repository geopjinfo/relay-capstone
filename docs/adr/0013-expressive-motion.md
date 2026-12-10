<!-- doc: vetted 2026-12-10 -->
# ADR-0013: Expressive motion behind one switch

- **Status:** Accepted. Supersedes ADR-0005's "mechanical, no overshoot" stance and its library tiers where this record says so; everything else in ADR-0005 stands.
- **Date:** 2026-12-10

## Context
ADR-0005 kept console motion plain on purpose: four short durations (80 to 240 ms), one easing with no overshoot, counters that tick, and only `motion/mini`, `motion/react-mini` and, in the builder, `motion/react`. The result is correct and accessible. Next to the app preview's motion layer, though, it reads as static. Approving a request gives no felt confirmation, live runs don't visibly stream, and the landing page doesn't move at all.

George asked for more animation, motion and parallax on 2026-12-10, using lightweight libraries, with a setting to reduce it. The app preview's audit (`AUDIT.md`, "Motion system") specifies what that means: a 420 ms reveal step, springs for overlays, staggered list entrances, count-ups, scroll-linked reveals and pointer parallax on the landing and sign-in pages.

The reduce switch already exists. REQ-348 gives Appearance > Motion with System, Reduced and Full. `data-motion` is set on `<html>` before first paint, and `prefersReducedMotion()` plus the `motion-cut` CSS variant read it.

## Decision
**Durations.** Keep ADR-0005's tokens and add one:

| Token | Value | Use |
|---|---|---|
| `--dur-slow` | 420 ms | a page section or card revealing, a chart drawing in, a count-up |

Direct feedback still finishes within `--dur-base`. A press answers at once with a 0.965 scale, then a state change, then a toast.

**Easing.** Keep `--ease` for state changes. Add `--ease-enter` (`cubic-bezier(0.2, 0.8, 0.2, 1)`) for entrances; exits use ease-in and stay shorter than their entrance (`--dur-exit-factor`).

**Springs**, for overlays only: dialogs, menus, popovers and toasts. Stiffness 520, damping 34, which settles with a small overshoot. Nothing in a list, table or graph springs.

**What may move.** These are allowed, each once per navigation and never on a re-render of the same route (a filter, tab or poll):
- Staggered row entrance on a list's first load, at most 16 rows; the rest show at once.
- Section reveals in view, at most 10.
- Numbers that count up once per visit, ticking to their value.
- Charts that draw in.
- Self-drawing check marks and stamps on a confirmed action.
- On the landing and sign-in pages only: scroll-linked story steps and pointer or scroll parallax of at most 12 px.

**Properties.** Animate `transform`, `opacity` and `clip-path`, plus ADR-0005's SVG `stroke-dashoffset` and `background-color` for change flashes. Never layout properties.

**Library.** `motion@14.14.0`, still pinned. Besides ADR-0005's tiers, `src/motion/` may import the named functions `spring`, `stagger`, `inView` and `scroll` from the `motion` entry, tree-shaken, and pass them to mini `animate`. No other part of the main entry comes in, and nothing outside `src/motion/` imports it. The lint rule that bans the `motion` entry becomes an allow-list of those four names.

**One switch, still.** Every effect goes through `src/motion/`, which reads `prefersReducedMotion()` and returns a finished animation when motion is cut. CSS effects sit under the `motion-cut` variant. Under Reduced, or System with the OS asking for less:
- State still changes and is still announced: toasts appear, dialogs open and progress fills.
- Nothing slides, springs, staggers, counts up, parallaxes or auto-scrolls.

The REQ-348 setting and `prefers-reduced-motion` are hard requirements for every effect this record allows.

**Unchanged from ADR-0005:**
- Rule 1 (purposeful).
- Rule 4: polled data never moves rows; a changed row flashes once.
- Rule 5 (meaning never rests on motion alone).
- Rules 7 and 8 (pause, stop, hide; no more than three flashes a second).
- The CSP constraints: no injected `<style>`, CSSOM and Web Animations only.
- `popLayout` stays banned.
- `motion/react` stays in the builder and graph chunk.

## Budgets
- The four named imports may add at most 6 KB gzip to the console's first load.
- The landing page keeps its 30 KB script cap.
- The PR that first imports each function records the measured size in `EXPERIMENTS.md` and re-runs the CSP smoke test (REQ-349). If a function breaks either budget, it doesn't come in.

## Alternatives
| Option | Why not |
|---|---|
| Keep ADR-0005 as is | George asked for more motion; the preview shows the console reads as flat next to it. |
| The full `motion` hybrid `animate` | About 27 KB gzip for independent transforms and value types the wrappers don't need. Named imports into mini `animate` cover springs, stagger and scroll. |
| `motion/react` across the console | About 50 KB gzip on first load; ADR-0005's reasons stand. |
| GSAP or Lottie for the landing story | CSP conflicts and bundle cost, as in ADR-0005. |
| Springs everywhere, as in many product UIs | Overshoot on data (rows, charts, graph nodes) reads as imprecise. Overlays are where a spring helps you see where something came from. |

## Consequences
- More motion means more to keep honest. Each new effect lands with a test that it is skipped under Reduced, and the browser motion checks (REQ-349) cover the new imports.
- `tokens.css`, `src/motion/tokens.ts` and the token test gain `--dur-slow` and `--ease-enter` in the first PR that uses them.
- ADR-0005 stays as written. This record is the one to read for what changed.

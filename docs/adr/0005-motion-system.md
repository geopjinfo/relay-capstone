<!-- doc: vetted 2026-12-01 -->
# ADR-0005: Motion system: brand C tokens, nine rules, and the `motion` library in three tiers

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
v2 adds motion to the console, builder and landing page: toasts, popovers, a run playback on the graph, status changes that arrive by polling, and the logo's plot animation. Three things constrain it.

- **CSP.** The console runs under `default-src 'self'` with no nonce (REQ-083), so nothing may inject a `<style>` element. Setting styles through the CSSOM and the Web Animations API is allowed.
- **Brand C** (ADR-0003) is mechanical and exact: short durations, no overshoot, stepped progress, counters that tick rather than tween.
- **Accessibility.** WCAG 2.2.2 (pause, stop, hide), 2.3.1 (three flashes) and 2.3.3 (animation from interactions), plus users who ask for reduced motion.

Libraries were measured on 2026-11-28 in headless Chromium under `default-src 'self'`, built with esbuild and production React 19.3.1: `motion/mini` `animate` is 3.4 KB gzip with 0 CSP violations; `motion/react-mini` `useAnimate` adds about 3.3 KB on top of React with 0 violations; `motion/react` with `LazyMotion`, `domAnimation` and `AnimatePresence` adds about 34 KB with 0 violations; the hybrid `motion` `animate` is 26.7 KB. `AnimatePresence mode="popLayout"` injected a `<style>` element and produced one violation. GSAP, Lottie, Rive and NumberFlow were ruled out earlier for CSP or size. George chose the `motion` library over hand-written Web Animations on 2026-11-28.

## Decision
**Tokens** (REQ-347) live in `tokens.css`, theme-free, with a TypeScript mirror in `apps/console/src/motion/tokens.ts`:

| Token | Value | Use |
|---|---|---|
| `--dur-instant` | 80 ms | press, toggle, chip colour change |
| `--dur-fast` | 120 ms | hover, focus, tooltip, row highlight |
| `--dur-base` | 160 ms | popover, menu, dialog, collapse |
| `--dur-watch` | 240 ms | state the user watches (a graph node changing state); never on the path of a click |
| `--dur-exit-factor` | 0.75 | exits run at three quarters of their entrance |
| `--ease` | `cubic-bezier(0.4, 0, 0.2, 1)` | the one easing; no overshoot |
| `--ease-progress` | `steps(8, end)` | progress and plotting, like a pen |
| `--loop-max-count`, `--loop-max-time` | 3 cycles, 5 s | the cap on any decorative loop |

**Rules.**
1. Purposeful: a motion confirms an action, shows where something came from or went, or shows that something changed. Otherwise it is cut.
2. Direct feedback finishes within `--dur-base`. `--dur-watch` is for watched state only.
3. Animate `transform`, `opacity`, SVG `stroke-dashoffset` and `background-color` only; collapse uses `grid-template-rows`, never `height`.
4. Data that arrives by polling or by the change feed never moves rows. A changed row may flash its background once (rule 9).
5. Meaning never rests on motion alone: every animated state also has text, an icon and colour, and the live announcer (REQ-253a) reads it.
6. Reduced motion: `prefers-reduced-motion: reduce` and the in-app setting (System, Reduced, Full; REQ-348, `data-motion` on `<html>`) share one CSS variant and one `prefersReducedMotion()`. Under reduced, movement becomes nothing or a fade of at most `--dur-fast`, loops stop, view transitions skip and counters jump to their value.
7. Pause, stop, hide: decorative loops stop by themselves within 3 cycles or 5 s. The only indefinite motion is the running indicator, which is progress, and it stops under reduced motion. Live updates have the Live/Paused control.
8. Nothing flashes more than three times a second; pulses run at 1 Hz or slower.
9. Change flash: a changed cell or row tints its background once and fades; under reduced motion it shows a static "updated" mark instead.

**Library** (REQ-350): `motion@14.14.0`, pinned exactly, in three tiers.

| Tier | Import | Where | Added gzip |
|---|---|---|---|
| 1 | `animate` from `motion/mini` | `src/motion/animate.ts` (nudge, flash, plot), the landing page demo | 3.4 KB |
| 2 | `useAnimate` from `motion/react-mini` | chip morph, collapse, popover enter and exit (toasts use CSS transitions instead, D-589) | about 3.3 KB |
| 3 | `LazyMotion strict` + `domAnimation` + `m.*` + `AnimatePresence` from `motion/react` | the builder and graph chunk only | about 34 KB |

Call sites go through `src/motion/`, which reads the tokens and returns an already finished animation under reduced motion, so no call site passes a raw duration. CSS stays the first choice for hover and simple enter.

**Guards** (REQ-349): a lint rule bans `lottie-web`, `@rive-app/*`, `@lottiefiles/*`, `gsap` and `@number-flow/*`, bans `AnimatePresence mode="popLayout"`, and bans `motion/react` outside the builder and graph chunk. A browser smoke test runs each tier, a `style.setProperty`, an SVG SMIL animation and a `<ViewTransition>` under the console's CSP and expects zero `securitypolicyviolation` events. Since REQ-356 lint also confines `motion/mini` and `motion/react-mini` to `src/motion/`, and a source test holds every transition and keyframe to rule 3.

**Budgets:** tiers 1 and 2 add at most 7 KB gzip to the console's first load; tier 3 adds at most 36 KB gzip to the builder chunk, whose budget is 200 KB gzip; the landing page uses tier 1 only, inside its 30 KB script cap.

## Alternatives
| Option | Why not |
|---|---|
| No library: CSS, native Web Animations and `<ViewTransition>` | About 0 KB, but every sequence, interrupt and exit-on-unmount is hand-written. George chose the library. |
| `motion/react` everywhere | About 50 KB gzip on the first load against a 200 KB budget, for work `react-mini` already does on console screens. |
| The hybrid `motion` `animate` | 26.7 KB for springs and independent transforms that brand C doesn't use. |
| GSAP, Lottie, Rive, NumberFlow | CSP conflicts or bundle cost. |
| The motion study's longer ladder (70 to 320 ms, Carbon easings, an overshoot easing) | Written before the brand; C is faster and has no overshoot. |

## Consequences
- One more runtime dependency; each upgrade re-runs the CSP smoke test and the bundle check.
- `popLayout` is unavailable. `mode="wait"` or `"sync"` covers the same cases.
- Brand C motion is plain on purpose. If something feels flat, the fix is a clearer state change, not a longer or bouncier one.

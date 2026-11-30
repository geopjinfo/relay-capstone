<!-- doc: vetted 2026-11-30 -->
# ADR-0002: Console styling with Tailwind v4 over brand tokens

- **Status:** Accepted
- **Date:** 2026-11-30

## Context
CODING_STANDARDS section 12 left styling open and recommended CSS Modules plus one `global.css`. In practice v1 shipped one hand-written `global.css` of element selectors and no modules. v2 adds about fifty screens (PLAN-v2 screen list), a brand direction (C "Instrument", approved 2026-11-28) with forty-odd role and status tokens in two themes, and Base UI primitives that shadcn generates as Tailwind class lists (REQ-242). The console runs under `default-src 'self'` (REQ-083), so nothing may inject a `<style>` tag or a `style` attribute at runtime, and every asset must be a same-origin file. The plan's dependency batch D5 (2026-11-28) approved Tailwind v4.

## Decision
The console styles with Tailwind v4 utility classes, compiled at build time by `@tailwindcss/vite` into one static stylesheet. Colours exist only as the brand's role tokens in `src/styles/tokens.css`, exposed to Tailwind through `@theme inline` with the stock palette switched off. Element defaults sit in `@layer base` so utilities override them. Fonts are self-hosted woff2 files from Fontsource.

## Alternatives
| Option | Why not |
|---|---|
| CSS Modules plus `global.css` (the old recommendation) | Every shadcn/Base UI primitive would need hand-porting from class lists to modules, and fifty screens of modules drift from the tokens without a check that sees them all. |
| Tailwind v3 with PostCSS | v4's CSS-first `@theme` reads the tokens directly and needs no JS config; v3 is in maintenance. |
| CSS-in-JS (Emotion, styled-components) | Injects `<style>` tags at runtime, which the CSP forbids (REQ-083, REQ-203a). |
| Vanilla Extract or Panda | Build-time and CSP-safe, but neither is what the Base UI primitives are generated in, and both add a build plugin plus a runtime-shaped API for no gain here. |

## Consequences
- A colour outside the brand can't be written as a class, and `styles.test.ts` asserts every brand pair and every button variant in both themes, so the contrast rules of REQ-084 now cover the whole palette rather than a hand-kept list.
- Build output stays a plain CSS file plus woff2 files; `build.test.ts` and the browser CSP check (REQ-203b) keep proving it.
- Class lists in JSX get long; shared patterns go into a component (`Button`) or a class helper (`buttonClass`), not `@apply`.
- Tailwind's preflight resets headings and lists, so `global.css` restates the base typography from the brand (page title 600 at 20/28).
- `tailwindcss` and `@tailwindcss/vite` are build-time only; nothing from them reaches the JavaScript bundle.

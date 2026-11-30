/**
 * Body limits for the production-only routes (REQ-269, D-301). Their bodies are a few fields, so
 * a big one is a mistake or an attack and is refused before it is read in full. The pack routes
 * keep the global 1 MiB (BODY_LIMIT_BYTES), so graded answers are v1's.
 */
export const SMALL_BODY_BYTES = 8 * 1_024;
/** Routes whose body is empty or `{}`. */
export const EMPTY_BODY_BYTES = 1_024;

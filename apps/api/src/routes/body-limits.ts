/**
 * Body limits for the production-only routes (REQ-269, D-301). Their bodies are a few fields, so
 * a big one is a mistake or an attack and is refused before it is read in full. The pack routes
 * keep the global 1 MiB (BODY_LIMIT_BYTES), so graded answers are v1's.
 */
export const SMALL_BODY_BYTES = 8 * 1_024;
/** Routes whose body is empty or `{}`. */
export const EMPTY_BODY_BYTES = 1_024;
/** A builder sidecar (REQ-313): the contract caps the layout itself at 448 KiB, so any valid one fits. */
export const BUILDER_UI_BODY_BYTES = 512 * 1_024;
/** A builder draft (REQ-314): a definition, up to 1 MiB as on PUT /workflows, plus its layout. */
export const BUILDER_DRAFT_BODY_BYTES = 1_536 * 1_024;
/**
 * A description to compile into a builder draft (REQ-562): 4,000 characters, each up to 6 bytes
 * once JSON-escaped (`\uXXXX`), plus the wrapper, so any valid one fits.
 */
export const DESCRIBE_BODY_BYTES = 25 * 1_024;
/** A builder sample or pin (REQ-334): the contract caps the data at 256 KiB. */
export const SAMPLE_BODY_BYTES = 320 * 1_024;
/** A saved test case (REQ-337): the service caps the case at 64 KiB; this leaves room for the wrapper. */
export const TEST_CASE_BODY_BYTES = 80 * 1_024;
/** A wait_event delivery (REQ-284): the contract caps the payload at 64 KiB, plus name and key. */
export const WAIT_EVENT_BODY_BYTES = 80 * 1_024;
/**
 * An OpenAPI spec (REQ-493, REQ-496): the contract caps the text at 16 Mi characters, and JSON
 * escaping grows quotes, backslashes and newlines to two bytes each. GitHub's spec, 14 MB as text,
 * is 15 MB escaped; twice the cap leaves room for a YAML spec heavy on quotes and newlines.
 */
export const INTEGRATION_SPEC_BODY_BYTES = 32 * 1_024 * 1_024;
/**
 * A console error report (REQ-474 part three): up to 50 stack lines of 500 characters, each up to
 * 6 bytes once JSON-escaped, plus a 100-character name, so any valid one fits.
 */
export const CLIENT_ERROR_BODY_BYTES = 150 * 1_024;
/**
 * An integration mark (REQ-511): two SVG files of at most 32 KiB each, each byte at most 6 once
 * JSON-escaped (`\uXXXX`), plus the wrapper, so any file the sanitiser could take fits.
 */
export const INTEGRATION_MARK_BODY_BYTES = 2 * 6 * 32 * 1_024 + 1_024;

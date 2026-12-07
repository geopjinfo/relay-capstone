/** Caps on what an import reads and produces (REQ-493, D-1290). */
export const OPENAPI_IMPORT_LIMITS = Object.freeze({
  /** The spec text, and its parsed value once YAML aliases expand. 16 MiB; GitHub's REST spec is 14.5 MB. */
  maxBytes: 16 * 1024 * 1024,
  /** YAML text; parsing it takes about 30 bytes of heap per byte, JSON about 6 (EXPERIMENTS.md). */
  maxYamlBytes: 5 * 1024 * 1024,
  maxOperations: 2000,
  /** Nesting of arrays and objects anywhere in the parsed spec. */
  maxDocumentDepth: 128,
  /** Nesting of subschemas inside one schema; a $ref doesn't count, it stays a reference. */
  maxSchemaDepth: 64,
  maxEnumValues: 1000,
  maxComponentSchemas: 10_000,
  /** Hops through components.parameters, requestBodies or responses before giving up. */
  maxRefHops: 8,
  /** `yaml`'s alias-expansion guard; with maxBytes it stops a "billion laughs" document. */
  maxYamlAliases: 100,
  /** Params and output schemas of every step plus the defs they use, as compact JSON. Stripe's: 15.4 MB. */
  maxOutputBytes: 24 * 1024 * 1024,
  /** Subschemas visited to build one run-time check; past it the rest goes unchecked. */
  maxCheckNodes: 1000,
  maxWarnings: 100,
  maxNameLength: 120,
  maxDescriptionLength: 1000,
});

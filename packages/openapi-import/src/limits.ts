/** Caps on what an import reads and produces (REQ-493, D-1290). */
export const OPENAPI_IMPORT_LIMITS = Object.freeze({
  /** The spec text, and its parsed value once YAML aliases expand. */
  maxBytes: 5 * 1024 * 1024,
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
  /** Params and output schemas of every step plus the defs they use, as compact JSON. */
  maxOutputBytes: 16 * 1024 * 1024,
  /**
   * Subschemas one step's schemas may expand to, references followed once and recursion counted
   * once. A validator visits at most this many per value it checks.
   */
  maxSchemaCost: 50_000,
  /**
   * Subschemas one value may be checked against at once (anyOf branches, allOf parts, refs at
   * the same level). Work per body is about this times the values in it.
   */
  maxChecksPerValue: 256,
  maxWarnings: 100,
  maxNameLength: 120,
  maxDescriptionLength: 1000,
});

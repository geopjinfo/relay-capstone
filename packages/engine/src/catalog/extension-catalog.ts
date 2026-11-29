// The extension catalog (REQ-207): node and trigger specs beyond pack/data/node_catalog.json, in
// the same file shape, loaded only when RELAY_EXT_CATALOG is on. It lives in code, not under pack/,
// so the pack stays byte-identical and the images need no new path. A new entry lands with its
// executor and its name in EXTENSION_TYPES (catalog.ts); the loader refuses either one alone.
export const EXTENSION_CATALOG_FILE: {
  readonly triggers: readonly unknown[];
  readonly nodes: readonly unknown[];
} = Object.freeze({ triggers: Object.freeze([]), nodes: Object.freeze([]) });

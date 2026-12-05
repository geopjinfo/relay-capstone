// The extension catalog (REQ-207): node and trigger specs beyond pack/data/node_catalog.json, in
// the same file shape, loaded only when RELAY_EXT_CATALOG is on. It lives in code, not under pack/,
// so the pack stays byte-identical and the images need no new path. A new entry lands with its
// executor and its name in EXTENSION_TYPES (catalog.ts); the loader refuses either one alone.
export const EXTENSION_CATALOG_FILE: {
  readonly triggers: readonly unknown[];
  readonly nodes: readonly unknown[];
} = Object.freeze({
  triggers: Object.freeze([]),
  nodes: Object.freeze([
    Object.freeze({
      type: 'code',
      description:
        'Runs JavaScript or TypeScript in a sandbox with no network, filesystem or timers. The code is the body of function (input) and returns a JSON value that must match output_schema (REQ-497).',
      side_effect: false,
      requires_approval: false,
      params: {
        language: { type: 'string', required: true, enum: ['javascript', 'typescript'] },
        // Never templated: a template here would splice run data into the program itself.
        source: { type: 'string', required: true },
        input: {
          type: 'object',
          required: true,
          templatable: true,
          description: 'The values the code is given, by template path lookup',
        },
        output_schema: {
          type: 'object',
          required: true,
          description: 'JSON Schema the returned value must conform to',
        },
        clock: {
          type: 'string',
          required: false,
          enum: ['none', 'seeded'],
          description: 'seeded gives the code a fixed clock and a repeatable Math.random',
        },
      },
      output: 'defined by output_schema',
    }),
  ]),
});

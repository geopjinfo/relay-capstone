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
      type: 'match_input',
      description:
        'Routes a run on the shape of its input (REQ-623). The first case whose JSON Schema the value matches names the route; later nodes compare {{nodes.<id>.output.route}}. Deterministic, no side effect.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        value: Object.freeze({ type: 'string', required: true, templatable: true }),
        routing: Object.freeze({ type: 'object', required: true }),
      }),
      output: Object.freeze({ route: 'string', matched: 'boolean', case_index: 'number|null' }),
      notes:
        'value is usually "{{trigger.body}}" and must render to a JSON object, or no case matches. routing is {"cases": [{"route": "order", "schema": {...}}], "default": "other"}: 1 to 20 cases, each schema under the usage.input_schema rules (object root, no regex, no references, at most 8 KiB). With no match and no default the step fails with no_route_matched.',
    }),
  ]),
});

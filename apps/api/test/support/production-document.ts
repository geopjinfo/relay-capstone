const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const recordAt = (node: Record<string, unknown>, key: string): Record<string, unknown> => {
  const found = node[key];
  if (isRecord(found)) return found;
  const made: Record<string, unknown> = {};
  node[key] = made;
  return made;
};

const readAt = (node: Record<string, unknown>, key: string): Record<string, unknown> => {
  const found = node[key];
  return isRecord(found) ? found : {};
};

/**
 * The production document (REQ-228) is the single-mode api's with the operations only a multi-mode
 * api registers (REQ-780's operator routes, REQ-781's grants) appended, so the SDK and the leak
 * matrix see every route either mode serves. Neither api changes; this only joins their documents.
 * `differing` names any operation or schema both document differently, which must stay empty.
 */
export function withMultiOnlyRoutes(
  single: unknown,
  multi: unknown,
): { readonly doc: Record<string, unknown>; readonly differing: readonly string[] } {
  if (!isRecord(single) || !isRecord(multi)) throw new Error('an OpenAPI document is an object');
  const doc = structuredClone(single);
  const differing: string[] = [];
  const paths = recordAt(doc, 'paths');
  for (const [path, item] of Object.entries(readAt(multi, 'paths'))) {
    if (!isRecord(item)) continue;
    const into = recordAt(paths, path);
    for (const [method, op] of Object.entries(item)) {
      if (!(method in into)) into[method] = structuredClone(op);
      else if (JSON.stringify(into[method]) !== JSON.stringify(op)) {
        differing.push(`${method} ${path}`);
      }
    }
  }
  const schemas = recordAt(recordAt(doc, 'components'), 'schemas');
  for (const [name, schema] of Object.entries(readAt(readAt(multi, 'components'), 'schemas'))) {
    if (!(name in schemas)) schemas[name] = structuredClone(schema);
    else if (JSON.stringify(schemas[name]) !== JSON.stringify(schema)) {
      differing.push(`schema ${name}`);
    }
  }
  return { doc, differing };
}

/**
 * Search params stay plain text in both directions, so `?workflowId=123` stays the string
 * "123" and v1 links keep their exact shape (TanStack's default would JSON-encode values).
 */
export function parseSearch(search: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(search.startsWith('?') ? search.slice(1) : search));
}

export function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (typeof value === 'string') params.set(key, value);
  }
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

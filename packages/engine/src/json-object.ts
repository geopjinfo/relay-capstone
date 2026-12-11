/** True for a JSON object: not null and not an array. Class instances count; callers hold parsed JSON. */
export function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

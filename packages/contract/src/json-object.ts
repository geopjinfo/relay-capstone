/**
 * The contract's own object guard, the engine's twin: browser entries such as narrate.ts may not
 * import the engine, and common.ts would pull full zod into them (D-2622).
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import type { WorkflowDefinition } from '@relay/contract';
import { SECRET_NAME } from '../app/template-use.js';

// The contract's TENANT_PATTERN; the console imports contract types only, and a unit test keeps
// the two equal.
export const TENANT = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Mirrors the engine's secretKeySites + isSecretRef: an object with a `$secret` key is a site
// whatever else it holds, and only a lone, well-named `$secret` is a reference.
function walk(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, out);
    return;
  }
  if (!isRecord(value)) return;
  if (Object.hasOwn(value, '$secret')) {
    const ref = value['$secret'];
    if (typeof ref === 'string' && Object.keys(value).length === 1 && SECRET_NAME.test(ref))
      out.add(ref);
    return;
  }
  for (const v of Object.values(value)) walk(v, out);
}

/**
 * The secret names a definition's steps reference, sorted (REQ-384). Every `{"$secret": NAME}`
 * in any node's params: publish already refused a reference where it can't resolve, so a
 * published definition holds only the ones a run pins.
 */
export function referencedSecretNames(definition: WorkflowDefinition): string[] {
  const out = new Set<string>();
  for (const node of definition.nodes) walk(node.params ?? {}, out);
  return [...out].sort();
}

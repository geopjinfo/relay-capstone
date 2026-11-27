import { REDACTED, type RedactedDefinition } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';

/**
 * The definition as every response shows it: `trigger.secret` replaced, nothing else (REQ-045).
 * Copies into the contract's mutable shape, so the stored record stays frozen.
 */
export function redactDefinition(def: WorkflowDefinition): RedactedDefinition {
  const { secret, ...trigger } = def.trigger;
  return {
    ...def,
    trigger: secret === undefined ? { ...trigger } : { ...trigger, secret: REDACTED },
    limits: { ...def.limits },
    nodes: def.nodes.map((n) => ({ ...n })),
  };
}

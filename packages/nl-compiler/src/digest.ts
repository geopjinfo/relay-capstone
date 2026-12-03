import type { Catalog, NodeType, ParamSpec } from '@relay/engine';

// Short notes a model needs that the catalog's shape doesn't carry. Kept next to the digest so a
// new node type fails here first (the Record is exhaustive over NodeType).
const NODE_NOTES: Record<NodeType, string> = {
  http_request: 'Calls an HTTP endpoint. Output: {status, body}. A non-2xx fails the step.',
  condition:
    'Compares left and right and routes to on_true or on_false. The only type with two edges. greater_than and less_than need numbers.',
  delay: 'Waits a number of seconds, durably.',
  notify:
    "Sends a message. channel 'email' sends to an address, channel 'chat' to a channel like #ops.",
  ai: 'Asks a model. output_schema is a JSON Schema the answer must match; use enums for any value a condition tests. Output: the parsed answer.',
  approval:
    'Pauses the run until a human approves or rejects. message tells the approver what is at stake.',
  order_action: 'Refunds or replaces an order. Needs an approval node before it on every path.',
};

const TRIGGER_NOTES: Record<Catalog['triggerTypes'][number], string> = {
  webhook:
    'An HTTP POST starts the run; its JSON body is {{trigger.body}}. The server sets the secret.',
  schedule: 'Starts on a 5-field cron expression in trigger.cron.',
  manual: 'Started through the API; its input object is {{trigger.body}}.',
};

function param(p: ParamSpec): string {
  const bits = [p.type, p.required ? 'required' : 'optional'];
  if (p.enum !== null) bits.push(`one of ${p.enum.join('|')}`);
  if (p.templatable) bits.push('templatable');
  return `${p.name} (${bits.join(', ')})`;
}

/** The catalog as plain text for the prompt: every type, its params and the rules attached. */
export function catalogDigest(catalog: Catalog): string {
  const triggers = catalog.triggerTypes.map((t) => {
    const config = [...catalog.trigger(t).config.values()]
      .filter((p) => p.name !== 'secret')
      .map(param);
    return `- ${t}: ${TRIGGER_NOTES[t]}${config.length > 0 ? ` Config: ${config.join('; ')}.` : ''}`;
  });
  const nodes = catalog.nodeTypes.map((t) => {
    const spec = catalog.node(t);
    const flags = [
      spec.sideEffect ? 'side effect' : null,
      spec.requiresApproval ? 'requires approval' : null,
    ].filter((f): f is string => f !== null);
    const params = [...spec.params.values()].map(param).join('; ');
    const edges = spec.branches.length > 0 ? spec.branches.join(' and ') : 'next';
    return `- ${t}${flags.length > 0 ? ` [${flags.join(', ')}]` : ''}: ${NODE_NOTES[t]} Params: ${params}. Edges: ${edges}.`;
  });
  return ['Triggers:', ...triggers, '', 'Node types (the only ones that exist):', ...nodes].join(
    '\n',
  );
}

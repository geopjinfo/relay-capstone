import type { NodeDefinition, WorkflowDefinition } from '@relay/contract';

/** One line of a narration: a step (with its id), or where a path goes once it stops telling. */
export interface NarratedStep {
  readonly node_id: string | null;
  readonly text: string;
  readonly branches?: readonly NarratedBranch[];
}

export interface NarratedBranch {
  readonly label: 'If yes' | 'If no';
  readonly steps: readonly NarratedStep[];
}

export interface Narration {
  readonly start: string;
  readonly steps: readonly NarratedStep[];
  readonly notes: readonly string[];
}

/** Plain step names by catalog type, for types the narrator has no sentence of its own for. */
export type StepNames = Readonly<Record<string, string | undefined>>;

type Node = NodeDefinition;

const MAX_TEXT = 80;
const MAX_FIELDS = 6;
const MAX_CHOICES = 5;

// Same words as the catalog overlay's option labels, so the form and the narration agree.
const OPS: Readonly<Record<string, string>> = {
  equals: 'is',
  not_equals: 'is not',
  greater_than: 'is more than',
  less_than: 'is less than',
  contains: 'contains',
};
const UNITS = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
] as const;

// Definition text is untrusted: control and bidi characters could hide or reorder what's shown.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;

function clean(s: string): string {
  const flat = s.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

/** A template path in words: `trigger.body.order_id` is "the input's order_id". */
function ref(path: string): string {
  const [head, second, ...rest] = path.trim().split('.');
  if (head === 'trigger' && second === 'body') {
    return rest.length === 0 ? 'the input' : `the input's ${rest.join('.')}`;
  }
  if (head === 'nodes' && second !== undefined && rest[0] === 'output') {
    const field = rest.slice(1).join('.');
    return field === '' ? `${second}'s answer` : `${second}'s ${field}`;
  }
  return `{{${path.trim()}}}`;
}

const TEMPLATE = /\{\{([^}]*)\}\}/g;
const WHOLE = /^\{\{([^}]*)\}\}$/;

/** A param value in words: a lone template as plain words, other text quoted with refs bracketed. */
function value(v: unknown, numeric = false): string {
  if (typeof v === 'string') {
    const whole = WHOLE.exec(v.trim());
    if (whole?.[1] !== undefined) return clean(ref(whole[1]));
    if (numeric && v.trim() !== '' && Number.isFinite(Number(v))) return clean(v);
    return `"${clean(v.replace(TEMPLATE, (_m, p: string) => `[${ref(p)}]`))}"`;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return v === undefined ? '(not set)' : clean(JSON.stringify(v));
}

function list(items: readonly string[], last: 'and' | 'or'): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1) ?? ''}`;
}

function capped(items: readonly string[], max: number, last: 'and' | 'or'): string {
  const shown =
    items.length > max ? [...items.slice(0, max), `${String(items.length - max)} more`] : items;
  return list(shown, last);
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function aiFields(schema: unknown): string[] {
  const props = isRecord(schema) ? schema['properties'] : undefined;
  if (!isRecord(props)) return [];
  return Object.entries(props).map(([key, spec]) => {
    const choices = isRecord(spec) ? spec['enum'] : undefined;
    const name = clean(key);
    return Array.isArray(choices) && choices.length > 0
      ? `${name} (${capped(
          choices.map((c) => clean(String(c))),
          MAX_CHOICES,
          'or',
        )})`
      : name;
  });
}

function duration(v: unknown): string {
  if (v === undefined) return '(not set)';
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) return `for ${value(v)} seconds`;
  const [unit, size] = UNITS.find(([, s]) => v % s === 0) ?? ['second', 1];
  const n = v / size;
  return `${String(n)} ${n === 1 ? unit : `${unit}s`}`;
}

function sentence(node: Node, names: StepNames): string {
  const p = node.params ?? {};
  switch (node.type) {
    case 'ai': {
      const fields = aiFields(p['output_schema']);
      return fields.length === 0
        ? 'Asks AI for an answer.'
        : `Asks AI to answer with ${capped(fields, MAX_FIELDS, 'and')}.`;
    }
    case 'condition': {
      const op = typeof p['op'] === 'string' ? p['op'] : '';
      const numeric = op === 'greater_than' || op === 'less_than';
      return `Checks whether ${value(p['left'])} ${OPS[op] ?? clean(op)} ${value(p['right'], numeric)}.`;
    }
    case 'approval':
      return 'Waits for a person to approve. A rejection stops the run.';
    case 'delay':
      return `Waits ${duration(p['seconds'])}.`;
    case 'notify':
      return p['channel'] === 'chat'
        ? `Posts a chat message to ${value(p['to'])}.`
        : `Emails ${value(p['to'])}${p['subject'] === undefined ? '' : ` with the subject ${value(p['subject'])}`}.`;
    case 'http_request':
      return `Sends a ${typeof p['method'] === 'string' ? clean(p['method']) : 'HTTP'} request to ${value(p['url'])}.`;
    case 'order_action': {
      const order = `the order named by ${value(p['order_id'])}`;
      if (p['action'] === 'replacement') return `Sends a replacement for ${order}.`;
      return p['amount_usd'] === undefined
        ? `Refunds in full ${order}.`
        : `Refunds $${value(p['amount_usd'])} of ${order}.`;
    }
    default: {
      const name = names[node.type];
      return name === undefined
        ? `Runs a ${clean(node.type)} step.`
        : `Runs the ${clean(name)} step.`;
    }
  }
}

function startOf(def: WorkflowDefinition): string {
  const t = def.trigger;
  switch (t.type) {
    case 'webhook':
      return 'Starts when a webhook arrives.';
    case 'manual':
      return 'Starts when someone starts it by hand or through the API.';
    case 'schedule':
      return `Starts on the schedule ${value(t.cron)} (${clean(t.timezone ?? 'UTC')}).`;
    default:
      return `Starts from a ${clean(t.type)} trigger.`;
  }
}

/**
 * A definition in plain English (REQ-327): the same definition always reads the same, steps in
 * run order with each condition's branches nested under it. Only the first step with an id
 * is told, as publish refuses a definition that repeats one anyway.
 */
export function narrate(def: WorkflowDefinition, names: StepNames = {}): Narration {
  const byId = new Map<string, Node>();
  for (const n of def.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const told = new Set<string>();
  const onPath = new Set<string>();

  const walk = (from: string | null | undefined): NarratedStep[] => {
    const out: NarratedStep[] = [];
    const mine: string[] = [];
    for (let id = from; ;) {
      if (id === null || id === undefined || id === '') {
        out.push({ node_id: null, text: 'The run ends.' });
        break;
      }
      const node = byId.get(id);
      if (node === undefined) {
        out.push({ node_id: null, text: `Goes to ${clean(id)}, a step that doesn't exist.` });
        break;
      }
      if (told.has(id)) {
        const text = onPath.has(id)
          ? `Goes back to ${clean(id)}.`
          : `Continues at ${clean(id)}, described above.`;
        out.push({ node_id: null, text });
        break;
      }
      told.add(id);
      onPath.add(id);
      mine.push(id);
      if (node.type === 'condition') {
        const branches: NarratedBranch[] = [
          { label: 'If yes', steps: walk(node.on_true) },
          { label: 'If no', steps: walk(node.on_false) },
        ];
        out.push({ node_id: node.id, text: sentence(node, names), branches });
        break;
      }
      out.push({ node_id: node.id, text: sentence(node, names) });
      id = node.next;
    }
    for (const id of mine) onPath.delete(id);
    return out;
  };

  const steps =
    def.nodes.length === 0 ? [{ node_id: null, text: 'It has no steps yet.' }] : walk(def.entry);
  const never = [...byId.keys()].filter((id) => !told.has(id)).map(clean);
  const notes = [
    `A run takes at most ${String(def.limits.max_steps)} steps.`,
    ...(never.length === 0 ? [] : [`Never runs: ${never.join(', ')}.`]),
  ];
  return { start: startOf(def), steps, notes };
}

function lines(steps: readonly NarratedStep[], indent: string): string[] {
  return steps.flatMap((s) => [
    `${indent}- ${s.node_id === null ? '' : `${clean(s.node_id)}: `}${s.text}`,
    ...(s.branches ?? []).flatMap((b) => [
      `${indent}  ${b.label}:`,
      ...lines(b.steps, `${indent}  `),
    ]),
  ]);
}

/** The narration as plain text, for tests, copying and places with no list markup. */
export function narrationText(n: Narration): string {
  return [n.start, ...lines(n.steps, ''), ...n.notes].join('\n');
}

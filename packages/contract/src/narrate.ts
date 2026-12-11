import type { NodeDefinition, WorkflowDefinition } from './workflows.js';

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
const MAX_NEVER = 10;
// Deeper nesting is cut short, so a long chain of conditions can't exhaust the stack.
const MAX_DEPTH = 25;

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
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;

/** Untrusted text made safe to show: one line, no hidden or reordering characters, capped. */
export function plainText(s: string): string {
  const flat = s.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_TEXT) return flat;
  // Never cut between the two halves of a surrogate pair.
  const high = /[\ud800-\udbff]/.test(flat.charAt(MAX_TEXT - 2));
  return `${flat.slice(0, high ? MAX_TEXT - 2 : MAX_TEXT - 1)}…`;
}
const clean = plainText;

/** An own string entry only, so a type or op like `constructor` never reads an inherited key. */
function own(table: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const v = Object.hasOwn(table, key) ? table[key] : undefined;
  return typeof v === 'string' ? v : undefined;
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

function isJsonObject(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function aiFields(schema: unknown): string[] {
  const props = isJsonObject(schema) ? schema['properties'] : undefined;
  if (!isJsonObject(props)) return [];
  return Object.entries(props).map(([key, spec]) => {
    const choices = isJsonObject(spec) ? spec['enum'] : undefined;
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

/** One step in plain English, from its params; also the Steps list's summary of it (REQ-317). */
export function stepSentence(node: Node, names: StepNames = {}): string {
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
      return `Checks whether ${value(p['left'])} ${own(OPS, op) ?? clean(op)} ${value(p['right'], numeric)}.`;
    }
    case 'approval':
      return 'Waits for a person to approve. A rejection stops the run.';
    case 'delay':
      return `Waits ${duration(p['seconds'])}.`;
    case 'notify':
      if (p['channel'] === 'chat') return `Posts a chat message to ${value(p['to'])}.`;
      if (p['channel'] !== 'email') return `Sends a message to ${value(p['to'])}.`;
      return `Emails ${value(p['to'])}${p['subject'] === undefined ? '' : ` with the subject ${value(p['subject'])}`}.`;
    case 'http_request':
      return `Sends a ${typeof p['method'] === 'string' ? clean(p['method']) : 'HTTP'} request to ${value(p['url'])}.`;
    case 'call_operation': {
      const op = typeof p['operation'] === 'string' ? clean(p['operation']) : '(no operation)';
      const from =
        typeof p['integration'] === 'string' ? clean(p['integration']) : '(no integration)';
      const method = typeof p['method'] === 'string' ? `${clean(p['method'])} ` : '';
      const version = typeof p['version'] === 'number' ? ` version ${String(p['version'])}` : '';
      return `Calls ${method}${op} on ${from}${version}.`;
    }
    case 'order_action': {
      const order = `the order named by ${value(p['order_id'])}`;
      const action = p['action'];
      const amount = p['amount_usd'];
      if (action === 'replacement') return `Sends a replacement for ${order}.`;
      if (action !== 'refund') {
        return action === undefined
          ? `Acts on ${order}, but no action is set.`
          : `Acts on ${order} with the action ${value(action)}.`;
      }
      if (amount === undefined) return `Refunds in full ${order}.`;
      return `Refunds ${typeof amount === 'number' ? `$${String(amount)}` : value(amount)} of ${order}.`;
    }
    default: {
      const name = own(names, node.type);
      return name === undefined
        ? `Runs a ${clean(node.type)} step.`
        : `Runs the ${clean(name)} step.`;
    }
  }
}

// Without recursion, so it holds however deep the walk above was cut short.
function reachable(entry: string, byId: ReadonlyMap<string, Node>): Set<string> {
  const seen = new Set<string>();
  const todo = [entry];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    const node = byId.get(id);
    if (node === undefined || seen.has(id)) continue;
    seen.add(id);
    const outs = node.type === 'condition' ? [node.on_true, node.on_false] : [node.next];
    for (const o of outs) if (typeof o === 'string') todo.push(o);
  }
  return seen;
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

  const walk = (from: string | null | undefined, depth: number): NarratedStep[] => {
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
      if (depth > MAX_DEPTH) {
        out.push({ node_id: null, text: 'More steps follow, nested too deep to tell here.' });
        break;
      }
      told.add(id);
      onPath.add(id);
      mine.push(id);
      if (node.type === 'condition') {
        const branches: NarratedBranch[] = [
          { label: 'If yes', steps: walk(node.on_true, depth + 1) },
          { label: 'If no', steps: walk(node.on_false, depth + 1) },
        ];
        out.push({ node_id: node.id, text: stepSentence(node, names), branches });
        break;
      }
      out.push({ node_id: node.id, text: stepSentence(node, names) });
      id = node.next;
    }
    for (const id of mine) onPath.delete(id);
    return out;
  };

  const steps =
    def.nodes.length === 0
      ? [{ node_id: null, text: 'It has no steps yet.' }]
      : def.entry === ''
        ? [{ node_id: null, text: 'No first step is set, so the run ends.' }]
        : walk(def.entry, 0);
  const reached = reachable(def.entry, byId);
  const never = [...byId.keys()].filter((id) => !reached.has(id)).map(clean);
  const notes = [
    `A run takes at most ${String(def.limits.max_steps)} steps.`,
    ...(never.length === 0 ? [] : [`Never runs: ${capped(never, MAX_NEVER, 'and')}.`]),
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

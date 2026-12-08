import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { addCheckFirst, type PatternNode } from '@relay/contract/check-before-send';
import {
  connect,
  deleteSteps,
  done,
  fail,
  freeId,
  isCondition,
  linksOf,
  portsOf,
  reachable,
  repeatedIds,
  setEntry,
  setParam,
  type EditResult,
  type NodeDef,
  type Port,
} from './edits.js';
import { missingFor, showIn } from './approval-context.js';
import { addApprovalBefore, approvalEdge, type Issue } from './issues.js';
import { formFields } from './param-form.js';
import { stepRows } from './steps-order.js';

/**
 * A one-click change that clears a finding (REQ-516). Applying it is one undo step; `select` is
 * what to select afterwards and `added` the ids it created.
 */
export interface Fix {
  readonly label: string;
  readonly said: string;
  readonly apply: (definition: WorkflowDefinition) => EditResult & {
    readonly select?: readonly string[];
    readonly added?: readonly string[];
    /** What to say when it depends on the edit, such as the id a new step got. */
    readonly said?: string;
  };
}

const NODE_PATH = /^nodes\.(\d+)(?:\.|$)/;
const EDGE_PATH = /^nodes\.\d+\.(next|on_true|on_false)$/;
const PARAM_PATH = /^nodes\.(\d+)\.params\.([^.]+)$/;

/** The node a finding's path names, only while it still has the id the finding gave. */
function nodeAt(definition: WorkflowDefinition, issue: Issue): NodeDef | undefined {
  const m = NODE_PATH.exec(issue.path);
  if (m === null || issue.node_id === null) return undefined;
  const node = definition.nodes[Number(m[1])];
  return node?.id === issue.node_id ? node : undefined;
}

// Edits refuse a repeated id, so a fix that would need one is never offered.
function single(definition: WorkflowDefinition, node: NodeDef | undefined): node is NodeDef {
  return node !== undefined && !repeatedIds(definition).has(node.id);
}

const EDGE_KEYS = ['next', 'on_true', 'on_false'] as const;

/**
 * The step cap lint's count for the shortest run from entry to an end, each node run one step, read as the
 * step cap lint reads it: an id names its first node, a null way out or none at all ends the run,
 * and a link to an unknown id goes nowhere.
 */
export function fewestSteps(definition: WorkflowDefinition): number | null {
  const byId = new Map<string, NodeDef>();
  for (const n of definition.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const entry = byId.get(definition.entry);
  if (entry === undefined) return null;
  const dist = new Map<string, number>([[entry.id, 1]]);
  const queue = [entry];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    if (node === undefined) continue;
    const d = dist.get(node.id) ?? 0;
    const targets = EDGE_KEYS.flatMap((k) => (node[k] === undefined ? [] : [node[k]]));
    if (targets.length === 0 || targets.includes(null)) return d;
    for (const target of targets) {
      const next = target == null ? undefined : byId.get(target);
      if (next !== undefined && !dist.has(next.id)) {
        dist.set(next.id, d + 1);
        queue.push(next);
      }
    }
  }
  return null;
}

const portOf = (raw: string | undefined): Port | undefined =>
  raw === 'next' || raw === 'on_true' || raw === 'on_false' ? raw : undefined;

function deleteFix(id: string, node: NodeDef): Fix {
  return {
    label: `Delete ${id}`,
    said: `Deleted ${id}.`,
    apply: (d) => deleteSteps(d, [id], isCondition(node) ? { [id]: 'end' } : {}),
  };
}

// The lookup a new check starts with: "send when the lookup finds none". The author sets the URL,
// which the next check flags until it's there, and can change what the check compares.
const CHECK_FIRST_DEFAULT = { url: '', field: 'body.count', op: 'equals', value: '0' } as const;

/**
 * REQ-481: puts a GET lookup and a condition in front of a send. The helper's nodes are plain
 * TypeScript, so existing steps keep their own params and only take the helper's edges; the two
 * it adds carry text params only.
 */
function checkFirst(d: WorkflowDefinition, sendId: string): ReturnType<Fix['apply']> {
  // Steps are matched back by id, so a repeated id anywhere could swap one step for another.
  const result =
    repeatedIds(d).size > 0
      ? ({ ok: false } as const)
      : addCheckFirst(d, sendId, CHECK_FIRST_DEFAULT);
  if (!result.ok) {
    return fail('unknown_node', `${sendId} changed since the check. Wait for the next check.`);
  }
  const before = new Map(d.nodes.map((n) => [n.id, n]));
  const edges = (n: PatternNode): Pick<NodeDef, Port> => {
    const out: { -readonly [K in Port]?: string | null } = {};
    for (const k of EDGE_KEYS) {
      const target = n[k];
      if (target !== undefined) out[k] = target;
    }
    return out;
  };
  const nodes = result.definition.nodes.map((n): NodeDef => {
    const old = before.get(n.id);
    if (old !== undefined) return { ...old, ...edges(n) };
    const params = Object.fromEntries(
      Object.entries(n.params ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
    return { id: n.id, type: n.type, params, ...edges(n) };
  });
  return {
    ...done({ ...d, entry: result.definition.entry, nodes }),
    select: [result.lookupId],
    added: [result.lookupId, result.checkId],
    said: `Added ${result.lookupId} and ${result.checkId} before ${sendId}. Set the lookup's URL, then what the check compares.`,
  };
}

/**
 * At most two fixes for a finding, each checked against the definition as it is now: a finding
 * from a check a moment behind the edits gets none rather than a fix that does the wrong thing.
 */
export function fixesFor(
  definition: WorkflowDefinition,
  issue: Issue,
  catalog: readonly CatalogNode[] = [],
): readonly Fix[] {
  const node = nodeAt(definition, issue);
  switch (issue.code) {
    case 'approval_path_missing':
    case 'approval_already_used': {
      const target = issue.path_node_ids?.at(-1);
      if (target === undefined || approvalEdge(definition, issue) === null) return [];
      return [
        {
          label: `Add an approval before ${target}`,
          said: `Added an approval before ${target}.`,
          apply: (d) => {
            const result = addApprovalBefore(d, issue);
            return result.ok && result.id !== undefined
              ? {
                  ...result,
                  select: [result.id],
                  added: [result.id],
                  said: `Added ${result.id} before ${target}.`,
                }
              : result;
          },
        },
      ];
    }
    case 'approval_context_missing': {
      const m = PARAM_PATH.exec(issue.path);
      const param = m?.[2];
      if (!single(definition, node) || m === null || param === undefined) return [];
      const step = Number(m[1]);
      const gates = missingFor(definition, step, param, catalog);
      const repeated = repeatedIds(definition);
      // Edits refuse a repeated id, and a gate whose message isn't text has nothing to add to.
      const editable = (gate: { gateIndex: number; gateId: string }): boolean => {
        const message = definition.nodes[gate.gateIndex]?.params?.['message'];
        return !repeated.has(gate.gateId) && (message === undefined || typeof message === 'string');
      };
      if (gates.length === 0 || !gates.every(editable)) return [];
      const where =
        gates.length === 1
          ? `${gates[0]?.gateId ?? ''}'s message`
          : `the ${String(gates.length)} approvals before ${node.id}`;
      return [
        {
          label: `Show it in ${where}`,
          said: `Added it to ${where}.`,
          apply: (d) => {
            let result: EditResult = done(d);
            for (const gate of missingFor(d, step, param, catalog)) {
              if (!result.ok) break;
              const message = result.definition.nodes[gate.gateIndex]?.params?.['message'];
              result = setParam(
                result.definition,
                gate.gateId,
                'message',
                showIn(typeof message === 'string' ? message : '', gate.raws),
              );
            }
            return result;
          },
        },
      ];
    }
    case 'unreachable_node': {
      if (!single(definition, node) || reachable(definition).has(node.id)) return [];
      return [deleteFix(node.id, node)];
    }
    case 'dangling_entry': {
      if (definition.nodes.some((n) => n.id === definition.entry)) return [];
      // Only a step nothing links to can be the start without cutting another step off.
      const repeated = repeatedIds(definition);
      const linked = new Set(definition.nodes.flatMap((n) => linksOf(n).map((l) => l.target)));
      const heads = definition.nodes.filter((n) => !repeated.has(n.id) && !linked.has(n.id));
      const first = heads.length === 1 ? heads[0]?.id : undefined;
      if (first === undefined) return [];
      return [
        {
          label: `Start at ${first}`,
          said: `The trigger now starts at ${first}.`,
          apply: (d) => setEntry(d, first),
        },
      ];
    }
    case 'dangling_reference': {
      const port = portOf(EDGE_PATH.exec(issue.path)?.[1]);
      if (port === undefined || !single(definition, node) || !portsOf(node).includes(port))
        return [];
      const target = node[port];
      if (target == null || definition.nodes.some((n) => n.id === target)) return [];
      const way =
        port === 'on_true' ? 'the Yes branch' : port === 'on_false' ? 'the No branch' : '';
      return [
        {
          label: way === '' ? 'End here instead' : `End ${way} here instead`,
          said:
            way === '' ? `${node.id} now ends the run.` : `${way} of ${node.id} now ends the run.`,
          apply: (d) => connect(d, { from: node.id, port }, null),
        },
      ];
    }
    case 'duplicate_node_id': {
      const index = Number(NODE_PATH.exec(issue.path)?.[1] ?? -1);
      const first = definition.nodes.findIndex((n) => n.id === issue.node_id);
      if (node === undefined || first === -1 || first >= index) return [];
      const id = freeId(definition, node.id);
      return [
        {
          label: `Rename this copy of ${node.id} to ${id}`,
          said: `Renamed a copy of ${node.id} to ${id}.`,
          // By position: the two steps share an id, so an edit by id can't tell them apart.
          apply: (d) =>
            d.nodes[index]?.id === node.id && freeId(d, node.id) === id
              ? {
                  ...done({ ...d, nodes: d.nodes.map((n, i) => (i === index ? { ...n, id } : n)) }),
                  select: [id],
                  added: [id],
                }
              : fail('unknown_node', 'That step changed since the check. Wait for the next check.'),
        },
      ];
    }
    case 'unknown_param': {
      // The whole key after `params.`: the finding's field stops at a dot inside the key.
      const prefix = /^nodes\.\d+\.params\./.exec(issue.path)?.[0];
      const key = prefix === undefined ? '' : issue.path.slice(prefix.length);
      if (key === '' || !single(definition, node) || !Object.hasOwn(node.params ?? {}, key))
        return [];
      return [
        {
          label: `Remove ${key}`,
          said: `Removed ${key} from ${node.id}.`,
          apply: (d) => setParam(d, node.id, key, undefined),
        },
      ];
    }
    case 'invalid_enum_value': {
      const key = issue.field;
      if (key === null || !single(definition, node)) return [];
      const value = node.params?.[key];
      const entry = catalog.find((c) => c.type === node.type);
      const field = entry === undefined ? undefined : formFields(entry).find((f) => f.key === key);
      if (typeof value !== 'string' || field === undefined) return [];
      // Only a near miss: a value that differs in case or spaces. Anything else is a choice.
      const wanted = value.trim().toLowerCase();
      const option = field.options.find((o) => o.value.toLowerCase() === wanted);
      if (option === undefined || option.value === value) return [];
      return [
        {
          label: `Use ${option.label}`,
          said: `${node.id} ${field.label} is now ${option.label}.`,
          apply: (d) => setParam(d, node.id, key, option.value),
        },
      ];
    }
    case 'step_cap_too_low': {
      const fewest = fewestSteps(definition);
      const cap = definition.limits.max_steps;
      if (fewest === null || fewest <= cap) return [];
      return [
        {
          label: `Raise the step cap to ${String(fewest)}`,
          said: `The step cap is now ${String(fewest)}.`,
          apply: (d) => done({ ...d, limits: { ...d.limits, max_steps: fewest } }),
        },
      ];
    }
    case 'ai_token_budget_zero': {
      if (!single(definition, node) || definition.limits.max_ai_tokens !== 0) return [];
      return [
        deleteFix(node.id, node),
        {
          label: 'Clear the AI token limit of 0',
          said: 'The workflow no longer sets max_ai_tokens.',
          apply: (d) => {
            const limits = { ...d.limits };
            delete limits.max_ai_tokens;
            return done({ ...d, limits });
          },
        },
      ];
    }
    case 'unprotected_send': {
      if (!single(definition, node) || repeatedIds(definition).size > 0) return [];
      // Offered only where the helper would add it: not on a send already checked first.
      if (!addCheckFirst(definition, node.id, CHECK_FIRST_DEFAULT).ok) return [];
      const id = node.id;
      return [
        {
          label: `Check before ${id} sends`,
          said: `Added a lookup and a check before ${id}.`,
          apply: (d) => checkFirst(d, id),
        },
      ];
    }
    default:
      return [];
  }
}

/**
 * The step to show after `current` when stepping through problems: the next step with a finding
 * in the Steps list's run order, wrapping round. Null when no step has one.
 */
export function nextProblem(
  definition: WorkflowDefinition,
  issues: readonly Issue[],
  current: string | null,
): string | null {
  const flagged = new Set(issues.flatMap((i) => (i.node_id === null ? [] : [i.node_id])));
  const order = [...new Set(stepRows(definition).map((r) => r.id))];
  const from = current === null ? -1 : order.indexOf(current);
  // After the current step in run order, then from the top.
  const rotated = [...order.slice(from + 1), ...order.slice(0, from + 1)];
  return rotated.find((id) => flagged.has(id)) ?? null;
}

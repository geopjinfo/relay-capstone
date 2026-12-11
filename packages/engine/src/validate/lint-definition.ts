import { withHttpRequestParams } from '../executors/http-request-params.js';
import { isNodeType, type Catalog, type ExtensionCatalog } from '../catalog/catalog.js';
import { stepSpec } from '../catalog/step-spec.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import { asNumber } from '../executors/condition.js';
import { isJsonObject } from '../json-object.js';
import { literalOrigin } from '../secrets/secret-ref.js';
import { templateReferences, type TemplateReference } from '../templates/resolve.js';
import {
  buildGraph,
  dominators,
  fewestStepsToEnd,
  reachableAvoiding,
  reachableFrom,
} from './graph.js';

/**
 * Lint codes (REQ-573, REQ-312, D-382, D-532). Lint is advice for an author: publish never runs it,
 * so a finding never blocks a publish or changes what publish answers.
 */
export type LintCode =
  | 'templated_url_origin'
  | 'template_unresolvable'
  | 'template_some_paths'
  | 'template_unknown_field'
  | 'approval_context_missing'
  | 'condition_not_numeric'
  | 'unreachable_node'
  | 'step_cap_too_low'
  // REQ-481: added by the api, which knows what each connection declares; never from lintDefinition.
  | 'unprotected_send'
  | 'mcp_approval_ignored'
  | 'webhook_replayable';

export interface LintFinding {
  readonly code: LintCode;
  /** Dotted path into the definition: `nodes.2.params.url`. */
  readonly path: string;
  /** Null for a finding about the whole workflow (`limits.max_steps`). */
  readonly nodeId: string | null;
  readonly message: string;
}

export interface LintOptions {
  /** The catalog publish uses; without it the checks that need node specs are skipped. */
  readonly catalog?: Catalog;
  /** RELAY_EXT_CATALOG's node specs, so an extension step is read by its own params (REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  /**
   * Output field names per node type, from the catalog's `output` (REQ-311). A type that isn't
   * listed, and `ai` (whose own `output_schema` says), are checked by their own rules.
   */
  readonly outputFields?: ReadonlyMap<string, readonly string[]>;
  /** Whether http_request's `response` mapping exists here (REQ-465); off, `fields` reads go unchecked. */
  readonly httpRequestParams?: boolean;
}

const TEMPLATE = '{{';

/** The keys an http_request's `response` mapping names; null with no mapping (shape unknown). */
function mappedKeys(node: NodeDef): readonly string[] | null {
  const response = node.params?.['response'];
  return isJsonObject(response) ? Object.keys(response) : null;
}

// A mapping holds up to 50 keys; a warning naming them all would bury the one it is about.
const KEYS_SHOWN = 10;

function keyList(keys: readonly string[]): string {
  if (keys.length === 0) return 'no fields';
  const shown = keys
    .slice(0, KEYS_SHOWN)
    .map((k) => `"${k}"`)
    .join(', ');
  const rest = keys.length - KEYS_SHOWN;
  return rest > 0 ? `${shown} and ${String(rest)} more` : shown;
}

function usesResponseFields(node: NodeDef): boolean {
  return Object.hasOwn(node.params ?? {}, 'response');
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringsIn);
  return [];
}

interface Use {
  readonly index: number;
  readonly param: string;
  readonly ref: Extract<TemplateReference, { kind: 'node' | 'trigger' }>;
}

/**
 * Every path reference in a node's templatable params; every param for a type no catalog knows.
 * A code step's `source` is a program, not a template, so only its `input` is read (D-1220).
 */
function usesIn(node: NodeDef, index: number, opts: LintOptions): Use[] {
  const params = node.params ?? {};
  const found =
    opts.catalog === undefined ? undefined : stepSpec(opts.catalog, opts.extension, node.type);
  // An http_request's query is read for references too (REQ-465).
  const spec = found === undefined ? undefined : withHttpRequestParams(found);
  const names = spec?.templatableParams ?? Object.keys(params);
  return names.flatMap((param) =>
    Object.hasOwn(params, param)
      ? stringsIn(params[param]).flatMap((text) =>
          templateReferences(text).flatMap((ref) =>
            ref.kind === 'node' || ref.kind === 'trigger' ? [{ index, param, ref }] : [],
          ),
        )
      : [],
  );
}

const at = (index: number, rest = ''): string => `nodes.${String(index)}${rest}`;

function lintUrlOrigins(def: WorkflowDefinition, out: LintFinding[]): void {
  def.nodes.forEach((node, index) => {
    if (node.type !== 'http_request') return;
    const url = node.params?.['url'];
    if (typeof url !== 'string' || !url.includes(TEMPLATE)) return;
    // The same test a secret-bearing step must pass (D-311): a literal http(s) scheme and host,
    // with any template only once the path, query or fragment has started.
    if (literalOrigin(url) !== null) return;
    out.push({
      code: 'templated_url_origin',
      path: at(index, '.params.url'),
      nodeId: node.id,
      message:
        'the scheme and host of this url are not literal: a template that builds the scheme, userinfo, host or port, or starts right where the host ends, is sent unencoded and decides where the request goes; write the scheme and host literally and template only the path, query or fragment',
    });
  });
}

/** `output_schema.properties` of an `ai` node, or null when it doesn't list them. */
function aiProperties(node: NodeDef): Readonly<Record<string, unknown>> | null {
  const schema = node.params?.['output_schema'];
  if (!isJsonObject(schema)) return null;
  const props = schema['properties'];
  return isJsonObject(props) ? props : null;
}

/** The properties an `ai` node's own `output_schema` declares, or null when it doesn't list them. */
function aiFields(node: NodeDef): readonly string[] | null {
  const props = aiProperties(node);
  return props === null ? null : Object.keys(props);
}

/** The enum values an `ai` node's `output_schema` gives a top-level field, or null. */
function aiEnum(node: NodeDef, field: string): readonly unknown[] | null {
  const prop = aiProperties(node)?.[field];
  if (!isJsonObject(prop)) return null;
  const values = prop['enum'];
  return Array.isArray(values) ? values : null;
}

function lintTemplates(
  def: WorkflowDefinition,
  uses: readonly Use[],
  opts: LintOptions,
  out: LintFinding[],
): void {
  const graph = buildGraph(def);
  if (graph.entry === undefined) return;
  const reach = reachableFrom(graph, graph.entry, true);
  const dom = dominators(graph);
  const after = new Map<number, Set<number>>();
  const reachesAfter = (x: number): Set<number> => {
    let s = after.get(x);
    if (s === undefined) {
      s = reachableFrom(graph, x, false);
      after.set(x, s);
    }
    return s;
  };
  const avoiding = new Map<number, Set<number>>();
  const firstVisit = (u: number): Set<number> => {
    let s = avoiding.get(u);
    if (s === undefined) {
      s = reachableAvoiding(graph, u);
      avoiding.set(u, s);
    }
    return s;
  };
  const seen = new Set<string>();
  for (const { index, param, ref } of uses) {
    if (ref.kind !== 'node' || !reach.has(index)) continue;
    const source = graph.byId.get(ref.nodeId);
    // An unknown id is publish's dangling_reference already.
    if (source === undefined) continue;
    const node = def.nodes[index];
    const from = def.nodes[source];
    if (node === undefined || from === undefined) continue;
    const path = at(index, `.params.${param}`);
    const once = (code: LintCode, message: string): void => {
      const key = `${code}|${path}|${ref.path}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ code, path, nodeId: node.id, message });
    };
    // The source must be able to run before the step's first visit: reached from entry without
    // passing the step itself. A value only produced after the step has run once (a loop back
    // to it, or a self-reference) is missing on that first visit, so the step always fails.
    const before = firstVisit(index).has(source) && reachesAfter(source).has(index);
    if (!before) {
      once(
        'template_unresolvable',
        `${ref.raw} reads "${from.id}", which never runs before "${node.id}", so this step fails every time it runs`,
      );
      continue;
    }
    const always = source !== index && (dom.get(index)?.has(source) ?? false);
    if (!always) {
      once(
        'template_some_paths',
        `${ref.raw} reads "${from.id}", which runs before "${node.id}" on some paths only; on the others the step fails because the value is missing`,
      );
    }
    const field = ref.field[0];
    if (field === undefined) continue;
    if (opts.httpRequestParams === true && from.type === 'http_request' && field === 'fields') {
      const name = ref.field[1];
      const keys = mappedKeys(from);
      if (name !== undefined && keys !== null && !keys.includes(name)) {
        once(
          'template_unknown_field',
          `${ref.raw} reads response field "${name}", but the response mapping of "${from.id}" maps ${keyList(keys)}`,
        );
      }
    }
    const listed =
      from.type === 'ai' ? aiFields(from) : (opts.outputFields?.get(from.type) ?? null);
    // A response mapping adds `fields` to an http_request's output (REQ-465).
    const known =
      listed !== null && from.type === 'http_request' && usesResponseFields(from)
        ? [...listed, 'fields']
        : listed;
    if (known !== null && !known.includes(field)) {
      once(
        'template_unknown_field',
        `${ref.raw} reads output field "${field}", but "${from.id}" answers with ${known.length === 0 ? 'no fields' : known.map((f) => `"${f}"`).join(', ')}`,
      );
    }
  }
}

/** The approval nodes from which `target` is reached with no other approval in between. */
function nearestGates(def: WorkflowDefinition, target: number): number[] {
  const graph = buildGraph(def);
  const preds = new Map<number, number[]>();
  graph.next.forEach((succ, n) => {
    for (const s of succ) preds.set(s, [...(preds.get(s) ?? []), n]);
  });
  // Only approvals a run can reach count: one that never runs never shows anything.
  const live =
    graph.entry === undefined ? new Set<number>() : reachableFrom(graph, graph.entry, true);
  const gates = new Set<number>();
  const seen = new Set<number>();
  const queue = [...(preds.get(target) ?? [])];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || seen.has(n) || !live.has(n)) continue;
    seen.add(n);
    if (def.nodes[n]?.type === 'approval') {
      gates.add(n);
      continue;
    }
    queue.push(...(preds.get(n) ?? []));
  }
  return [...gates].sort((a, b) => a - b);
}

// D-AO/S2: an approver should see what the sensitive step will act on. A templated value in the
// sensitive step that the gate's message never shows means "approve one thing, execute another".
function lintApprovalContext(
  def: WorkflowDefinition,
  catalog: Catalog,
  uses: readonly Use[],
  out: LintFinding[],
): void {
  def.nodes.forEach((node, index) => {
    if (!isNodeType(node.type) || !catalog.node(node.type).requiresApproval) return;
    const own = uses.filter((u) => u.index === index);
    if (own.length === 0) return;
    const reported = new Set<string>();
    for (const gate of nearestGates(def, index)) {
      const gateNode = def.nodes[gate];
      if (gateNode === undefined) continue;
      const shown = new Set(
        stringsIn(gateNode.params?.['message']).flatMap((text) =>
          templateReferences(text).flatMap((r) =>
            r.kind === 'node' || r.kind === 'trigger' ? [r.path] : [],
          ),
        ),
      );
      for (const { param, ref } of own) {
        if (shown.has(ref.path) || reported.has(`${param}|${ref.path}`)) continue;
        reported.add(`${param}|${ref.path}`);
        out.push({
          code: 'approval_context_missing',
          path: at(index, `.params.${param}`),
          nodeId: node.id,
          message: `"${node.id}" uses ${ref.raw}, but the approval "${gateNode.id}" never shows it in its message, so the approver can't see what they are approving`,
        });
      }
    }
  });
}

/**
 * `approval: none` on an agent's MCP tool reads like a waiver but does nothing: only the pinned
 * connection's `read_only_tools` lets a call skip its approval (REQ-470).
 */
function lintMcpApproval(def: WorkflowDefinition, out: LintFinding[]): void {
  def.nodes.forEach((node, index) => {
    if (node.type !== 'agent') return;
    const tools = node.params?.['tools'];
    if (typeof tools !== 'object' || tools === null || Array.isArray(tools)) return;
    const entries: readonly (readonly [string, unknown])[] = Object.entries(tools);
    for (const [name, tool] of entries) {
      if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) continue;
      if (!('mcp' in tool) || typeof tool.mcp !== 'object' || tool.mcp === null) continue;
      if (!('approval' in tool) || tool.approval !== 'none') continue;
      out.push({
        code: 'mcp_approval_ignored',
        path: `nodes.${String(index)}.params.tools.${name}.approval`,
        nodeId: node.id,
        message: `approval none has no effect on ${name}: every call to an MCP tool waits for an approval unless its connection lists the tool in read_only_tools`,
      });
    }
  });
}

function lintConditions(def: WorkflowDefinition, out: LintFinding[]): void {
  const byId = buildGraph(def).byId;
  def.nodes.forEach((node, index) => {
    if (node.type !== 'condition') return;
    const op = node.params?.['op'];
    if (op !== 'greater_than' && op !== 'less_than') return;
    for (const side of ['left', 'right'] as const) {
      const value = node.params?.[side];
      if (typeof value !== 'string') continue;
      const refs = templateReferences(value);
      let reason: string | null = null;
      if (refs.length === 0 && asNumber(value) === undefined) {
        reason = `"${value}" is not a number`;
      } else if (refs.length === 1 && refs[0]?.kind === 'node' && value.trim() === refs[0].raw) {
        const ref = refs[0];
        const from = byId.get(ref.nodeId);
        const source = from === undefined ? undefined : def.nodes[from];
        const field = ref.field[0];
        const values =
          source?.type === 'ai' && field !== undefined && ref.field.length === 1
            ? aiEnum(source, field)
            : null;
        if (
          values !== null &&
          values.every(
            (v) => typeof v !== 'number' && (typeof v !== 'string' || asNumber(v) === undefined),
          )
        ) {
          reason = `${ref.raw} is one of ${values.map((v) => JSON.stringify(v)).join(', ')}, none a number`;
        }
      }
      if (reason === null) continue;
      out.push({
        code: 'condition_not_numeric',
        path: at(index, `.params.${side}`),
        nodeId: node.id,
        message: `${op} compares numbers, but ${reason}, so this step fails`,
      });
    }
  });
}

function lintReach(def: WorkflowDefinition, out: LintFinding[]): void {
  const graph = buildGraph(def);
  if (graph.entry === undefined) return;
  const reach = reachableFrom(graph, graph.entry, true);
  def.nodes.forEach((node, index) => {
    // A duplicate id is publish's error; only the first node with an id is in the graph.
    if (graph.byId.get(node.id) !== index || reach.has(index)) return;
    out.push({
      code: 'unreachable_node',
      path: at(index),
      nodeId: node.id,
      message: `no path from the entry "${def.entry}" reaches "${node.id}", so it never runs`,
    });
  });
  const fewest = fewestStepsToEnd(graph);
  const cap = def.limits.max_steps;
  if (fewest === null) {
    out.push({
      code: 'step_cap_too_low',
      path: 'limits.max_steps',
      nodeId: null,
      message: `no run can reach an end, so every run ends failed at the step cap of ${String(cap)}`,
    });
  } else if (fewest > cap) {
    out.push({
      code: 'step_cap_too_low',
      path: 'limits.max_steps',
      nodeId: null,
      message: `the shortest run takes ${String(fewest)} steps, more than max_steps ${String(cap)}, so every run ends failed at the step cap`,
    });
  }
}

// These vendors sign the body but no time, so a copied delivery verifies again whenever it's sent.
const UNTIMED_SCHEMES: ReadonlySet<string> = new Set(['github', 'intercom']);

function lintReplay(def: WorkflowDefinition, out: LintFinding[]): void {
  const { trigger } = def;
  const scheme = trigger.signature_scheme;
  if (trigger.type !== 'webhook' || scheme === undefined || !UNTIMED_SCHEMES.has(scheme)) return;
  if (trigger.dedupe === true) return;
  out.push({
    code: 'webhook_replayable',
    path: 'trigger.dedupe',
    nodeId: null,
    message: `${scheme} signs no timestamp, so anyone holding a copy of one delivery can post it again and start another run; set dedupe: true (needs RELAY_TRIGGER_IDEMPOTENCY) so a repeat within 24 hours replays the first run instead`,
  });
}

/**
 * Lints a definition that already parses; same input in every profile, same findings, in a fixed
 * order: url origins, templates, approval context, conditions, reach, the step cap, MCP approvals
 * and webhook replay.
 */
export function lintDefinition(
  def: WorkflowDefinition,
  opts: LintOptions = {},
): readonly LintFinding[] {
  const out: LintFinding[] = [];
  lintUrlOrigins(def, out);
  const uses = def.nodes.flatMap((node, index) => usesIn(node, index, opts));
  lintTemplates(def, uses, opts, out);
  if (opts.catalog !== undefined) lintApprovalContext(def, opts.catalog, uses, out);
  lintConditions(def, out);
  lintReach(def, out);
  lintMcpApproval(def, out);
  lintReplay(def, out);
  return out;
}

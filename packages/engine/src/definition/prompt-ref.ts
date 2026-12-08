import type { NodeDef, WorkflowDefinition } from './definition.js';

/** The key a definition uses to name a registry prompt by its content: `{"$prompt": "<sha256>"}`. */
export const PROMPT_REF_KEY = '$prompt';

/** A prompt version's address: the lowercase hex sha256 of its UTF-8 text (REQ-282). */
export const PROMPT_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** The node types whose `prompt` param may name a registry prompt instead of holding the text. */
export const PROMPT_REF_NODE_TYPES: ReadonlySet<string> = new Set(['ai', 'agent']);

export interface PromptRefValue {
  readonly [PROMPT_REF_KEY]: string;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPromptKey(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && Object.hasOwn(value, PROMPT_REF_KEY);
}

/** Exactly one own key, `$prompt`, holding a well-formed hash. */
export function isPromptRef(value: unknown): value is PromptRefValue {
  if (!hasPromptKey(value)) return false;
  const hash = value[PROMPT_REF_KEY];
  return (
    Object.keys(value).length === 1 && typeof hash === 'string' && PROMPT_HASH_PATTERN.test(hash)
  );
}

function promptParam(node: NodeDef): unknown {
  return PROMPT_REF_NODE_TYPES.has(node.type) ? node.params?.['prompt'] : undefined;
}

/** Every hash the definition's ai and agent prompts name, sorted and once each. */
export function definitionPromptHashes(def: WorkflowDefinition): readonly string[] {
  const hashes = new Set<string>();
  for (const node of def.nodes) {
    const prompt = promptParam(node);
    if (isPromptRef(prompt)) hashes.add(prompt[PROMPT_REF_KEY]);
  }
  return [...hashes].sort();
}

export interface PromptRefProblem {
  readonly path: string;
  readonly message: string;
}

export type PromptResolution =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly problems: readonly PromptRefProblem[] };

/**
 * Replaces each ai or agent prompt reference with the text it names, so the version publish
 * freezes holds the text and a run never reads the registry (REQ-282). `bodies` maps the hashes
 * the workspace has to their text. Inline prompts, and `$prompt` objects anywhere else, are left
 * as they are: publish's catalog check judges the latter like any other value.
 */
export function resolvePromptRefs(
  def: WorkflowDefinition,
  bodies: ReadonlyMap<string, string>,
): PromptResolution {
  const problems: PromptRefProblem[] = [];
  const nodes = def.nodes.map((node, index): NodeDef => {
    const prompt = promptParam(node);
    if (!hasPromptKey(prompt)) return node;
    const path = `nodes.${String(index)}.params.prompt`;
    if (!isPromptRef(prompt)) {
      problems.push({
        path,
        message: `a prompt reference is {"${PROMPT_REF_KEY}": "<sha256 of the prompt, 64 lowercase hex>"} and nothing else`,
      });
      return node;
    }
    const hash = prompt[PROMPT_REF_KEY];
    const text = bodies.get(hash);
    if (text === undefined) {
      problems.push({ path, message: `no prompt in this workspace has hash ${hash}` });
      return node;
    }
    return { ...node, params: { ...node.params, prompt: text } };
  });
  if (problems.length > 0) return { ok: false, problems };
  const changed = nodes.some((node, i) => node !== def.nodes[i]);
  return { ok: true, definition: changed ? { ...def, nodes } : def };
}

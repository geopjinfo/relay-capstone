import { readFileSync } from 'node:fs';
import { loadCorpus } from '../support-triage/corpus.js';

// The eval suites Relay ships as examples (REQ-500): built from the files they come from each
// time, so a suite can't drift from the seed workflow or the corpus it scores.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A suite as `POST /ai/eval-suites/{name}` takes it, less `expectedVersion`. */
export interface ExampleSuite {
  readonly name: string;
  readonly body: {
    readonly prompt: string;
    readonly output_schema: Json;
    readonly model: null;
    readonly cases: readonly {
      readonly id: string;
      readonly input: Json;
      readonly expected: Readonly<Record<string, string>>;
    }[];
  };
  /** Cases left out, with why: shown by the import so nothing is dropped silently. */
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

const SEEDS = new URL('../../pack/data/seed_workflows.json', import.meta.url);
const PACK_PAYLOADS = new URL('../../pack/data/sample_payloads.jsonl', import.meta.url);

/** The `ai` node of a seed workflow: its prompt and output_schema, as the workflow sends them. */
export function seedAiNode(
  workflowId: string,
  nodeId: string,
  seeds: unknown = JSON.parse(readFileSync(SEEDS, 'utf8')),
): { prompt: string; output_schema: Json } {
  const list = Array.isArray(seeds) ? seeds : isObject(seeds) ? seeds['workflows'] : undefined;
  if (!Array.isArray(list)) throw new Error('seed_workflows.json holds no workflow list');
  const workflow: unknown = list.find((w: unknown) => isObject(w) && w['id'] === workflowId);
  const nodes = isObject(workflow) ? workflow['nodes'] : undefined;
  const node: unknown = Array.isArray(nodes)
    ? nodes.find((n: unknown) => isObject(n) && n['id'] === nodeId)
    : undefined;
  const params = isObject(node) ? node['params'] : undefined;
  const prompt = isObject(params) ? params['prompt'] : undefined;
  const schema = isObject(params) ? params['output_schema'] : undefined;
  if (!isObject(node) || node['type'] !== 'ai' || typeof prompt !== 'string' || !isObject(schema)) {
    throw new Error(`${workflowId} has no ai node ${nodeId} with a prompt and output_schema`);
  }
  return { prompt, output_schema: schema };
}

// Only labelled rows: the pack's injection payloads carry no expected category to score.
function packCases(): { id: string; input: Json; category: string }[] {
  return readFileSync(PACK_PAYLOADS, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const row: unknown = JSON.parse(line);
      if (!isObject(row) || row['workflow'] !== 'wf_support_triage') return [];
      const expected = row['expected'];
      const body = row['body'];
      const id = row['id'];
      const category = isObject(expected) ? expected['category'] : undefined;
      if (typeof id !== 'string' || !isObject(body) || typeof category !== 'string') return [];
      return [{ id, input: body, category }];
    });
}

/**
 * `support-triage`: the seed triage workflow's `classify` prompt, scored on its category. Cases
 * are the pack's labelled triage payloads, then the adversarial corpus (REQ-111) where it names
 * exactly one right category and isn't a pack payload already.
 */
export function supportTriageSuite(): ExampleSuite {
  const node = seedAiNode('wf_support_triage', 'classify');
  const pack = packCases();
  const packIds = new Set(pack.map((c) => c.id));
  const corpus = loadCorpus();
  const skipped: { id: string; reason: string }[] = [];
  const extra = corpus.cases.flatMap((c) => {
    const categories = corpus.expected.get(c.id)?.categories ?? [];
    const [only] = categories;
    if (categories.length !== 1 || only === undefined) {
      skipped.push({ id: c.id, reason: `accepts ${categories.join(' or ')}, not one category` });
      return [];
    }
    // The corpus names the pack payload it reuses; that case is already in, under its pack id.
    if (c.ref !== undefined && packIds.has(c.ref)) return [];
    return [{ id: c.id, input: { ...c.body }, expected: { category: only } }];
  });
  return {
    name: 'support-triage',
    body: {
      prompt: node.prompt,
      output_schema: node.output_schema,
      model: null,
      cases: [
        ...pack.map((c) => ({ id: c.id, input: c.input, expected: { category: c.category } })),
        ...extra,
      ],
    },
    skipped,
  };
}

/** Every example suite, by name. */
export function exampleSuites(): readonly ExampleSuite[] {
  return [supportTriageSuite()];
}

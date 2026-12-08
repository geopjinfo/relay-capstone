import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SCRIPTED_MODEL,
  answerFor,
  loadShowcaseScript,
  promptOf,
  scriptFromManifests,
  scriptedModel,
} from '../../src/scripted-model.js';

// REQ-509: the demo's scripted model answers a showcase's ai step with the template's own sample
// answer, and refuses anything else so the step fails rather than getting a made-up answer.
const TEMPLATES = fileURLToPath(new URL('../../../../templates', import.meta.url));
const script = loadShowcaseScript(TEMPLATES);

type Rec = Readonly<Record<string, unknown>>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown): Rec => (isRec(v) ? v : {});
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? Array.from<unknown>(v).map(rec) : []);
/** A value down a path of keys, or undefined. */
function at(v: unknown, ...path: string[]): unknown {
  let cur = v;
  for (const key of path) cur = rec(cur)[key];
  return cur;
}
const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

const manifest = (id: string): unknown =>
  JSON.parse(readFileSync(`${TEMPLATES}/${id}/manifest.json`, 'utf8'));

/** The prompt as the worker would resolve it for this trigger body. */
function render(prompt: string, body: Rec): string {
  return prompt.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) => {
    const parts = path.split('.');
    if (parts[0] === 'trigger' && parts[1] === 'body') return text(body[parts[2] ?? '']);
    return 'an earlier step said this';
  });
}

function aiPrompt(id: string, nodeId: string): string {
  const node = recs(at(manifest(id), 'definition', 'nodes')).find((n) => n['id'] === nodeId);
  return text(at(node, 'params', 'prompt'));
}

const samples = (id: string): Rec[] => recs(at(manifest(id), 'samples'));
const bodyOf = (s: Rec): Rec => rec(at(s, 'fixtures', 'trigger', 'body'));
const aiOf = (s: Rec): unknown => at(s, 'fixtures', 'ai');

const servers: { stop: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});

describe('REQ-509: the scripted demo model', () => {
  it('REQ-509: scripts every ai step of the three showcase templates, and nothing else', () => {
    expect(script.map((s) => `${s.templateId}/${s.nodeId}`).sort()).toEqual([
      'wf_incident_rollback/summarize',
      'wf_refund_once/check_policy',
      'wf_triage_guarded/classify',
    ]);
  });

  it('REQ-509: answers each showcase sample with that sample own answer', () => {
    const cases: [string, string][] = [
      ['wf_refund_once', 'check_policy'],
      ['wf_triage_guarded', 'classify'],
      ['wf_incident_rollback', 'summarize'],
    ];
    let answered = 0;
    for (const [id, nodeId] of cases) {
      for (const s of samples(id)) {
        const own = at(aiOf(s), nodeId);
        if (own === undefined) continue;
        const found = answerFor(script, render(aiPrompt(id, nodeId), bodyOf(s)));
        // Samples sharing an input share an answer, so either name may come back.
        expect(found).toMatchObject({
          ok: true,
          answer: at(own, 'answer'),
          step: `${id}/${nodeId}`,
        });
        answered++;
      }
    }
    expect(answered).toBeGreaterThanOrEqual(8);
  });

  it('REQ-509: refuses an edited input instead of guessing an answer', () => {
    const body = { ...bodyOf(rec(samples('wf_refund_once')[0])), amount_usd: 90 };
    const found = answerFor(script, render(aiPrompt('wf_refund_once', 'check_policy'), body));
    expect(found).toMatchObject({ ok: false, code: 'no_sample' });
    expect(at(found, 'message')).toMatch(/matches none/);
  });

  it('REQ-509: the injection sample has no scripted answer, so the guard and the schema do the work', () => {
    const injection = samples('wf_triage_guarded').find((s) => s['name'] === 'Try an injection');
    expect(injection).toBeDefined();
    expect(aiOf(rec(injection))).toBeUndefined();
    const found = answerFor(
      script,
      render(aiPrompt('wf_triage_guarded', 'classify'), bodyOf(rec(injection))),
    );
    expect(found).toMatchObject({ ok: false, code: 'no_sample' });
  });

  it('REQ-509: refuses a prompt no showcase step has', () => {
    expect(answerFor(script, 'Write a poem about queues.')).toMatchObject({
      ok: false,
      code: 'no_step',
    });
  });

  it('REQ-509: refuses rather than picks when samples with one input answer differently', () => {
    const twin = (answer: string) => ({
      name: answer,
      fixtures: { trigger: { body: { x: 'same' } }, ai: { ask: { answer: { pick: answer } } } },
    });
    const own = scriptFromManifests([
      {
        id: 'wf_twin',
        definition: {
          id: 'wf_twin',
          nodes: [{ id: 'ask', type: 'ai', params: { prompt: 'Pick for {{trigger.body.x}}.' } }],
        },
        samples: [twin('a'), twin('b')],
      },
    ]);
    expect(answerFor(own, 'Pick for same.')).toMatchObject({ ok: false, code: 'ambiguous' });
  });

  it('REQ-509: reads the resolved prompt from the first user message, not a repair turn', () => {
    expect(
      promptOf({
        messages: [
          { role: 'system', content: 'schema' },
          { role: 'user', content: 'the prompt' },
          { role: 'assistant', content: 'prose' },
          { role: 'user', content: 'Your reply did not validate' },
        ],
      }),
    ).toBe('the prompt');
    expect(promptOf({ messages: [{ role: 'system', content: 'x' }] })).toBeUndefined();
  });

  it('REQ-509: serves chat completions as an OpenAI-compatible model named for what it is', async () => {
    const model = scriptedModel({
      script,
      host: '127.0.0.1',
      port: 0,
      log: pino({ level: 'silent' }),
    });
    servers.push(model);
    const port = await model.start();
    const url = `http://127.0.0.1:${String(port)}/v1/chat/completions`;
    const sample = rec(samples('wf_triage_guarded')[0]);
    const prompt = render(aiPrompt('wf_triage_guarded', 'classify'), bodyOf(sample));
    const ok = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: 's' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    expect(ok.status).toBe(200);
    const body: unknown = await ok.json();
    expect(at(body, 'model')).toBe(SCRIPTED_MODEL);
    const content = text(at(recs(at(body, 'choices'))[0], 'message', 'content'));
    expect(JSON.parse(content)).toEqual(at(aiOf(sample), 'classify', 'answer'));

    const refused = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'anything else' }] }),
    });
    expect(refused.status).toBe(422);
    expect(at(await refused.json(), 'error')).toMatchObject({ type: 'no_step' });

    const bad = await fetch(url, { method: 'POST', body: '{nope' });
    expect(bad.status).toBe(400);
    const other = await fetch(`http://127.0.0.1:${String(port)}/v1/embeddings`, { method: 'POST' });
    expect(other.status).toBe(404);
  });
});

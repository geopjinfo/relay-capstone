import { readFileSync } from 'node:fs';
import { loadCatalog, type AiProvider, type AiRequest, type AiResponse } from '@relay/engine';

export const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

export const IDENTITY = {
  id: 'wf_compiled_test',
  name: 'Compiled workflow wf_compiled_test',
  webhookSecret: 'whsec_server_side_value_0001',
};

/** Answers from a list, one per call; the last one repeats. */
export class ScriptedAi implements AiProvider {
  readonly calls: AiRequest[] = [];
  constructor(private readonly answers: readonly string[]) {}
  complete(request: AiRequest): Promise<AiResponse> {
    this.calls.push(request);
    const text = this.answers[Math.min(this.calls.length, this.answers.length) - 1] ?? '';
    return Promise.resolve({
      text,
      usage: { prompt: 1, completion: 1 },
      model: request.model,
      finishReason: 'stop',
    });
  }
}

export const deps = (ai: AiProvider) => ({
  ai,
  catalog,
  model: 'test-model',
  maxTokens: 2048,
  timeoutMs: 5_000,
  identity: IDENTITY,
});

const notify = (id: string, next: string | null = null) => ({
  id,
  type: 'notify',
  params: { channel: 'email', to: '{{trigger.body.customer_email}}', message: 'Order confirmed' },
  next,
});

/** nl_demo_001 done right: a branch with an approval on one side. */
export const ORDER_FLOW = {
  trigger: { type: 'webhook' },
  entry: 'check_total',
  limits: { max_steps: 50 },
  nodes: [
    {
      id: 'check_total',
      type: 'condition',
      params: { left: '{{trigger.body.total}}', op: 'greater_than', right: '100' },
      on_true: 'manager_ok',
      on_false: 'confirm_now',
    },
    {
      id: 'manager_ok',
      type: 'approval',
      params: { message: 'Order over 100' },
      next: 'confirm_after',
    },
    notify('confirm_after'),
    notify('confirm_now'),
  ],
};

export const REFUND_NO_GATE = {
  trigger: { type: 'webhook' },
  entry: 'refund',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'refund',
      type: 'order_action',
      params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
      next: null,
    },
  ],
};

export const REFUND_GATED = {
  ...REFUND_NO_GATE,
  entry: 'gate',
  nodes: [
    {
      id: 'gate',
      type: 'approval',
      params: { message: 'Refund {{trigger.body.order_id}}?' },
      next: 'refund',
    },
    ...REFUND_NO_GATE.nodes,
  ],
};

export const answer = (workflow: unknown, explanation = 'Compiled.') =>
  JSON.stringify({ kind: 'workflow', explanation, workflow });
export const refusal = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: 'refusal',
    reason: 'The catalog has no database or CRM node.',
    missing_capabilities: ['postgres query', 'salesforce update'],
    ...extra,
  });

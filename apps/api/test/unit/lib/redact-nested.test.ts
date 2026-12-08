import { describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';
import {
  keepDraftSecrets,
  redactDraftDefinition,
  redactHeadersIn,
  restoreRedacted,
} from '../../../src/lib/redact.js';

const one = (type: string, params: Record<string, unknown>): WorkflowDefinition => ({
  id: 'wf_one',
  name: 'One',
  trigger: { type: 'manual' },
  entry: 'n',
  limits: { max_steps: 5 },
  nodes: [{ id: 'n', type, params, next: null }],
});

const nested = (depth: number, leaf: unknown): unknown =>
  depth === 0 ? leaf : { a: nested(depth - 1, leaf) };

const tool = (url: string, auth: unknown) => ({
  request: { method: 'POST', url, headers: { authorization: auth, Accept: 'json' } },
});
const agentDraft = (url: string, auth: unknown, type = 'agent') => ({
  id: 'wf_d',
  nodes: [{ id: 'agent', type, params: { prompt: 'p', tools: { refund: tool(url, auth) } } }],
});

describe('nested credential headers (REQ-045, D-1656)', () => {
  it('REQ-045: credential headers are redacted at any depth, whatever the node type, and nothing else changes', () => {
    const input = {
      tools: { refund: tool('https://x', 'Bearer tok'), list: [tool('https://y', 'Bearer t2')] },
      headers: { 'X-Api-Key': 'k', Accept: 'json' },
      output_schema: {
        properties: { headers: { properties: { Authorization: { type: 'string' } } } },
      },
    };
    expect(redactHeadersIn(input)).toEqual({
      tools: { refund: tool('https://x', REDACTED), list: [tool('https://y', REDACTED)] },
      headers: { 'X-Api-Key': REDACTED, Accept: 'json' },
      output_schema: {
        properties: { headers: { properties: { Authorization: { type: 'string' } } } },
      },
    });
    expect(redactHeadersIn('text')).toBe('text');
    expect(redactDraftDefinition(agentDraft('https://x', 'Bearer tok'))).toEqual(
      agentDraft('https://x', REDACTED),
    );
  });

  it('REQ-045: a draft save keeps a nested header only for the same node type, tool, method and URL', () => {
    const prev = agentDraft('https://x', 'Bearer tok');
    expect(keepDraftSecrets(agentDraft('https://x', REDACTED), prev)).toEqual(prev);
    // A moved URL, or another node type, keeps the placeholder for commit to refuse.
    expect(keepDraftSecrets(agentDraft('https://evil', REDACTED), prev)).toEqual(
      agentDraft('https://evil', REDACTED),
    );
    expect(keepDraftSecrets(agentDraft('https://x', REDACTED, 'code'), prev)).toEqual(
      agentDraft('https://x', REDACTED, 'code'),
    );
  });

  it('REQ-045: a credential header is hidden whatever its value holds, at any depth', () => {
    expect(
      redactHeadersIn({
        tools: {
          t: { request: { headers: { 'X-Api-Key': 1234567890, Authorization: { $secret: 'S' } } } },
        },
      }),
    ).toEqual({
      tools: { t: { request: { headers: { 'X-Api-Key': REDACTED, Authorization: REDACTED } } } },
    });
    // Past the depth cap the subtree is hidden whole rather than sent unchecked.
    const deep = redactHeadersIn(nested(80, { headers: { Authorization: 'tok' } }));
    expect(JSON.stringify(deep)).not.toContain('tok');
  });

  it("REQ-045: a nested header can't follow an edited node URL, even when its own object has no URL", () => {
    const stored = one('http_request', {
      method: 'POST',
      url: 'https://a.example',
      body: { headers: { Authorization: 'tok' } },
    });
    const back = one('http_request', {
      method: 'POST',
      url: 'https://a.example',
      body: { headers: { Authorization: REDACTED } },
    });
    const kept = restoreRedacted(back, stored);
    expect(kept.ok && kept.definition.nodes[0]?.params?.['body']).toEqual({
      headers: { Authorization: 'tok' },
    });
    const moved = one('http_request', {
      method: 'POST',
      url: 'https://attacker.example',
      body: { headers: { Authorization: REDACTED } },
    });
    expect(restoreRedacted(moved, stored)).toMatchObject({
      ok: false,
      path: 'body.nodes.0.params.body.headers.Authorization',
    });
  });

  it('REQ-045: a [Redacted] past the depth cap is refused on a PUT', () => {
    const stored = one('http_request', { url: 'https://a.example', deep: nested(80, 'x') });
    const back = one('http_request', { url: 'https://a.example', deep: nested(80, REDACTED) });
    expect(restoreRedacted(back, stored)).toMatchObject({ ok: false });
  });

  it("REQ-045: a draft save doesn't keep a call_operation header for another pinned operation", () => {
    const draft = (operation: string, key: unknown) => ({
      id: 'wf_d',
      nodes: [
        {
          id: 'call',
          type: 'call_operation',
          params: { integration: 'Pay', version: 1, operation, header: { 'x-api-key': key } },
        },
      ],
    });
    const prev = draft('create_charge', 'sk_live');
    expect(keepDraftSecrets(draft('create_charge', REDACTED), prev)).toEqual(prev);
    expect(keepDraftSecrets(draft('refund_charge', REDACTED), prev)).toEqual(
      draft('refund_charge', REDACTED),
    );
  });
});

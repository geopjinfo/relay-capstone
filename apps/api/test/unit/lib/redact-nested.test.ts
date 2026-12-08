import { describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import {
  keepDraftSecrets,
  redactDraftDefinition,
  redactHeadersIn,
} from '../../../src/lib/redact.js';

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
});

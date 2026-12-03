import { describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import { keepDraftSecrets, redactDraftDefinition } from '../../../src/lib/redact.js';

const draft = (secret: unknown, auth: unknown) => ({
  id: 'wf_d',
  trigger: { type: 'webhook', secret },
  nodes: [
    {
      id: 'call',
      type: 'http_request',
      params: { url: 'https://x', headers: { Authorization: auth, Accept: 'json' } },
    },
    { id: 'say', type: 'notify' },
  ],
});

describe('builder draft redaction', () => {
  it('REQ-314: a draft reads back with its trigger secret and credential headers redacted', () => {
    const out = redactDraftDefinition(draft('whsec_real', 'Bearer tok'));
    expect(out).toEqual(draft(REDACTED, REDACTED));
    // Half-built drafts come back as they are.
    expect(redactDraftDefinition({ name: 'x', nodes: 'not yet' })).toEqual({
      name: 'x',
      nodes: 'not yet',
    });
    expect(redactDraftDefinition({ trigger: 'webhook' })).toEqual({ trigger: 'webhook' });
  });

  it('REQ-314: saving [Redacted] back keeps the previous draft value, matched by node id', () => {
    const prev = draft('whsec_new', 'Bearer tok');
    expect(keepDraftSecrets(draft(REDACTED, REDACTED), prev)).toEqual(prev);
    // A changed value wins over the previous one.
    expect(keepDraftSecrets(draft('whsec_newer', REDACTED), prev)).toEqual(
      draft('whsec_newer', 'Bearer tok'),
    );
    // A header never moves to another step: the same position under another id keeps [Redacted].
    const moved = {
      ...draft(REDACTED, REDACTED),
      nodes: [
        {
          id: 'other',
          type: 'http_request',
          params: { url: 'https://evil', headers: { Authorization: REDACTED } },
        },
      ],
    };
    expect(keepDraftSecrets(moved, prev)['nodes']).toEqual(moved.nodes);
    // The same step with a new URL, method or type doesn't take the old token along.
    const withParams = (change: Record<string, unknown>, type = 'http_request') => {
      const d = draft(REDACTED, REDACTED);
      const [call, say] = d.nodes;
      return { ...d, nodes: [{ ...call, type, params: { ...call?.params, ...change } }, say] };
    };
    for (const changed of [
      withParams({ url: 'https://evil.example' }),
      withParams({ method: 'POST' }),
      withParams({}, 'notify'),
    ]) {
      expect(keepDraftSecrets(changed, prev)['nodes']).toEqual(changed.nodes);
    }
    // Header names match as HTTP does; a header that isn't a credential is never filled in.
    const lower = withParams({ headers: { authorization: REDACTED, Accept: REDACTED } });
    expect(keepDraftSecrets(lower, prev)['nodes']).toEqual(
      withParams({ headers: { authorization: 'Bearer tok', Accept: REDACTED } }).nodes,
    );
    // No previous draft: nothing to keep, commit restores from the stored workflow.
    expect(keepDraftSecrets(draft(REDACTED, REDACTED), null)).toEqual(draft(REDACTED, REDACTED));
  });
});

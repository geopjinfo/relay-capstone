import { describe, expect, it } from 'vitest';
import {
  REDACTED as CONTRACT_REDACTED,
  SECRET_NAME_PATTERN,
  type TemplateDetail,
} from '@relay/contract';
import {
  REDACTED,
  SECRET_NAME,
  beforePublish,
  credentialSummary,
  initialDraft,
  isHeaderField,
  requestOf,
  valueAt,
  type UseDraft,
} from '../../../src/app/template-use.js';

const detail: TemplateDetail = {
  id: 'wf_t',
  name: 'T',
  description: null,
  why: null,
  trigger_type: 'webhook',
  step_count: 1,
  step_types: ['notify'],
  fields: [
    { label: 'Webhook secret', pointer: '/trigger/secret' },
    { label: 'Channel', pointer: '/nodes/0/params/to' },
    { label: 'Cap', pointer: '/limits/max_steps' },
    { label: 'Loud', pointer: '/nodes/0/params/loud' },
    { label: 'Tags', pointer: '/nodes/0/params/a~1b' },
  ],
  samples: [],
  showcase: null,
  definition: {
    id: 'wf_t',
    name: 'T',
    trigger: { type: 'webhook', secret: '[Redacted]' },
    entry: 'n',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'n',
        type: 'notify',
        params: { to: '#x', loud: true, 'a/b': ['p'] },
        next: null,
      },
    ],
  },
};

describe('use-template form model (REQ-343)', () => {
  it('REQ-343: reads pointers with escapes and leaves the secret to its own step', () => {
    expect(valueAt(detail.definition, '/nodes/0/params/a~1b')).toEqual(['p']);
    expect(valueAt(detail.definition, '/nodes/9/params')).toBeUndefined();
    const d = initialDraft(detail);
    expect(d.name).toBe('T');
    expect(d.fields.map((f) => [f.pointer, f.kind, f.text])).toEqual([
      ['/nodes/0/params/to', 'text', '#x'],
      ['/limits/max_steps', 'number', '5'],
      ['/nodes/0/params/loud', 'boolean', 'true'],
      ['/nodes/0/params/a~1b', 'json', '[\n  "p"\n]'],
    ]);
    expect(d.secret).toEqual({ mode: 'generate' });
  });

  it('REQ-343: builds the body with typed values and no secret when Relay makes one', () => {
    const built = requestOf(detail, initialDraft(detail));
    expect(built).toEqual({
      ok: true,
      body: {
        name: 'T',
        values: {
          '/nodes/0/params/to': '#x',
          '/limits/max_steps': 5,
          '/nodes/0/params/loud': true,
          '/nodes/0/params/a~1b': ['p'],
        },
      },
    });
  });

  it('REQ-343: names every problem it can see before sending', () => {
    const d: UseDraft = {
      ...initialDraft(detail),
      name: ' ',
      id: '_x',
      fields: initialDraft(detail).fields.map((f) =>
        f.kind === 'number' ? { ...f, text: '' } : f.kind === 'json' ? { ...f, text: '[' } : f,
      ),
      secret: { mode: 'own', value: 'short' },
    };
    const built = requestOf(detail, d);
    expect(built.ok ? [] : Object.keys(built.problems).sort()).toEqual([
      '/limits/max_steps',
      '/nodes/0/params/a~1b',
      'id',
      'name',
      'secret',
    ]);
  });

  it('REQ-343: a whole-number setting refuses decimals, and hex or Infinity are not numbers', () => {
    const at = (text: string) => {
      const d = initialDraft(detail);
      const built = requestOf(detail, {
        ...d,
        fields: d.fields.map((f) => (f.kind === 'number' ? { ...f, text } : f)),
      });
      return built.ok
        ? built.body.values?.['/limits/max_steps']
        : built.problems['/limits/max_steps'];
    };
    expect(at('2.5')).toBe('Enter a whole number.');
    expect(at('0x10')).toBe('Enter a number.');
    expect(at('1e3')).toBe(1000);
    expect(at('Infinity')).toBe('Enter a number.');
    expect(at(' 7 ')).toBe(7);
  });

  it('REQ-343: sends an own secret and a chosen id', () => {
    const built = requestOf(detail, {
      ...initialDraft(detail),
      id: 'wf_mine',
      secret: { mode: 'own', value: 's'.repeat(16) },
    });
    expect(built.ok && built.body).toMatchObject({ id: 'wf_mine', webhook_secret: 's'.repeat(16) });
  });

  it('REQ-343: the before-you-publish list follows the template and the secret', () => {
    expect(beforePublish(detail, true)[0]).toBe(
      'Copy the webhook secret now. Relay shows it only this once.',
    );
    const manual = { ...detail, trigger_type: 'manual', fields: [] };
    expect(beforePublish(manual, false)).toEqual([
      'Try the draft with a sample in the builder before you publish it.',
      'Publish from the builder when the checks pass. Until then nothing runs.',
    ]);
  });
});

const keyed: TemplateDetail = {
  ...detail,
  trigger_type: 'manual',
  fields: [{ label: 'CRM token', pointer: '/nodes/0/params/headers/Authorization' }],
  definition: {
    ...detail.definition,
    trigger: { type: 'manual' },
    nodes: [
      {
        id: 'n',
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'https://crm.example.test/leads',
          headers: { Authorization: '[Redacted]' },
        },
        next: null,
      },
    ],
  },
};
const TOKEN = '/nodes/0/params/headers/Authorization';
const withCredential = (text: string, source: 'token' | 'secret') => {
  const d = initialDraft(keyed);
  return { ...d, fields: d.fields.map((f) => ({ ...f, text, source })) };
};

describe('use-template credentials (REQ-344)', () => {
  it('REQ-344: the console copies of REDACTED and the secret name rule match the contract', () => {
    expect(REDACTED).toBe(CONTRACT_REDACTED);
    expect(SECRET_NAME.source).toBe(SECRET_NAME_PATTERN.source);
  });

  it('REQ-344: a redacted header is a required credential, never prefilled with the marker', () => {
    const d = initialDraft(keyed);
    expect(d.fields).toEqual([
      {
        label: 'CRM token',
        pointer: TOKEN,
        kind: 'credential',
        text: '',
        source: 'token',
        header: true,
      },
    ]);
    const empty = requestOf(keyed, d);
    expect(empty.ok ? null : empty.problems[TOKEN]).toBe(
      'Enter the token, or use a stored secret.',
    );
  });

  it('REQ-344: a pasted token is sent as is, and a stored secret as a $secret reference', () => {
    const token = requestOf(keyed, withCredential('Bearer abc\n', 'token'));
    expect(token.ok && token.body.values).toEqual({ [TOKEN]: 'Bearer abc' });
    const secret = requestOf(keyed, withCredential(' CRM_TOKEN ', 'secret'));
    expect(secret.ok && secret.body.values).toEqual({ [TOKEN]: { $secret: 'CRM_TOKEN' } });
    const bad = requestOf(keyed, withCredential('1bad-name', 'secret'));
    expect(bad.ok ? null : bad.problems[TOKEN]).toMatch(/stored secret's name/);
  });

  it('REQ-344: Review never shows a token, and the publish list explains where it lives', () => {
    const [token] = withCredential('Bearer abc', 'token').fields;
    const [secret] = withCredential('CRM_TOKEN', 'secret').fields;
    const [unset] = initialDraft(keyed).fields;
    if (token === undefined || secret === undefined || unset === undefined)
      throw new Error('no field');
    expect(credentialSummary(token)).toBe('Set (hidden)');
    expect(credentialSummary(secret)).toBe('Stored secret CRM_TOKEN');
    expect(credentialSummary(unset)).toBe('Not set');
    const [blank] = withCredential('   ', 'token').fields;
    if (blank === undefined) throw new Error('no field');
    expect(credentialSummary(blank)).toBe('Not set');
    expect(beforePublish(keyed, false)).toContain(
      'A stored secret is checked when you publish, and needs RELAY_SECRETS on. A pasted token is kept in the workflow and shown as [Redacted].',
    );
    expect(beforePublish(detail, false).some((l) => l.includes('stored secret'))).toBe(false);
  });
});

describe('saved workspace templates in the use form (REQ-345)', () => {
  it('REQ-345: a text value still holding the marker is a problem and is not sent; the rewritten string is', () => {
    const d = initialDraft(detail);
    const masked: UseDraft = {
      ...d,
      fields: d.fields.map((f) =>
        f.pointer === '/nodes/0/params/to' ? { ...f, text: 'https://x.test/?key=[Redacted]' } : f,
      ),
    };
    expect(requestOf(detail, masked)).toEqual({
      ok: false,
      problems: { '/nodes/0/params/to': 'Replace [Redacted] with the real value.' },
    });
    const filled: UseDraft = {
      ...d,
      fields: d.fields.map((f) =>
        f.pointer === '/nodes/0/params/to' ? { ...f, text: 'https://x.test/?key=k1' } : f,
      ),
    };
    const result = requestOf(detail, filled);
    expect(result.ok && result.body.values?.['/nodes/0/params/to']).toBe('https://x.test/?key=k1');
  });

  it('REQ-345: only an http_request header value counts as a header, as the engine allows a stored secret there', () => {
    const t: TemplateDetail = {
      ...detail,
      definition: {
        ...detail.definition,
        nodes: [
          { id: 'h', type: 'http_request', params: { headers: { A: '[Redacted]' } }, next: 'o' },
          { id: 'o', type: 'call_operation', params: { header: { A: '[Redacted]' } }, next: null },
        ],
      },
    };
    expect(isHeaderField(t, '/nodes/0/params/headers/A')).toBe(true);
    expect(isHeaderField(t, '/nodes/0/params/query/A')).toBe(false);
    expect(isHeaderField(t, '/nodes/0/params/headers')).toBe(false);
    expect(isHeaderField(t, '/nodes/0/params/tools/0/headers/A')).toBe(false);
    expect(isHeaderField(t, '/nodes/1/params/header/A')).toBe(false);
    expect(isHeaderField(t, '/nodes/1/params/headers/A')).toBe(false);
    expect(isHeaderField(t, '/nodes/9/params/headers/A')).toBe(false);
  });
});

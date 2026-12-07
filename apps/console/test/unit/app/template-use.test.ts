import { describe, expect, it } from 'vitest';
import type { TemplateDetail } from '@relay/contract';
import {
  beforePublish,
  initialDraft,
  requestOf,
  valueAt,
  type UseDraft,
} from '../../../src/app/template-use.js';

const detail: TemplateDetail = {
  id: 'wf_t',
  name: 'T',
  description: null,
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
  needs_flags: [],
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

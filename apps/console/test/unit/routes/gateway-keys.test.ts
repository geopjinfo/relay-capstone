import { GatewayKeyInput } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { gatewayKeyDraft } from '../../../src/routes/gateway-keys.js';

const good = { label: ' CRM ', routes: 'openai/gpt-a\n\nopenai/gpt-b ', rpm: '60', budget: '$2.5' };

describe('REQ-423: the gateway key form', () => {
  it('REQ-423: turns the fields into input the contract accepts', () => {
    const draft = gatewayKeyDraft(good);
    expect(draft).toEqual({
      ok: true,
      input: {
        label: 'CRM',
        routes: ['openai/gpt-a', 'openai/gpt-b'],
        rpm_limit: 60,
        monthly_budget_micros: '2500000',
      },
    });
    if (draft.ok) expect(GatewayKeyInput.safeParse(draft.input).success).toBe(true);
  });

  it('REQ-423: names the first field the api would refuse', () => {
    const field = (change: Partial<typeof good>) => {
      const draft = gatewayKeyDraft({ ...good, ...change });
      return draft.ok ? null : draft.field;
    };
    expect(field({ label: '   ' })).toBe('label');
    expect(field({ label: 'a\u0007b' })).toBe('label');
    expect(field({ label: 'a\u0085b' })).toBe('label');
    expect(field({ label: 'x'.repeat(101) })).toBe('label');
    expect(field({ routes: '' })).toBe('routes');
    expect(field({ routes: 'no-slash' })).toBe('routes');
    expect(field({ routes: 'a/b\na/b' })).toBe('routes');
    expect(
      field({ routes: Array.from({ length: 21 }, (_, i) => `c/m${String(i)}`).join('\n') }),
    ).toBe('routes');
    expect(field({ rpm: '0' })).toBe('rpm');
    expect(field({ rpm: '10001' })).toBe('rpm');
    expect(field({ rpm: '1.5' })).toBe('rpm');
    expect(field({ budget: '' })).toBe('budget');
    expect(field({ budget: '1000000.000001' })).toBe('budget');
    expect(field({ budget: '1,000,000' })).toBeNull();
  });

  it('REQ-423: refuses every label the contract refuses, C1 controls included', () => {
    const labels = [
      'a\u0000b',
      'a\u001fb',
      'a\u007fb',
      'a\u0080b',
      'a\u0085b',
      'a\u009fb',
      ' ',
      'x'.repeat(101),
    ];
    for (const label of labels) {
      const draft = gatewayKeyDraft({ ...good, label });
      const contract = GatewayKeyInput.safeParse({
        label,
        routes: ['openai/gpt-a'],
        rpm_limit: 60,
        monthly_budget_micros: '1',
      });
      expect({ label, form: draft.ok, contract: contract.success }).toEqual({
        label,
        form: false,
        contract: false,
      });
    }
    expect(gatewayKeyDraft({ ...good, label: 'Caf\u00e9 \u00a0app' }).ok).toBe(true);
  });
});

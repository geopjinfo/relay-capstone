import { describe, expect, it } from 'vitest';
import { resolveTenancy } from '../../src/tenancy.js';

describe('RELAY_TENANCY', () => {
  it('REQ-701: single is the default in both profiles and graded reports no tenancy row', () => {
    expect(resolveTenancy({}, 'graded')).toEqual({ ok: true, mode: 'single', flag: null });
    expect(resolveTenancy({ RELAY_TENANCY: '' }, 'graded')).toEqual({
      ok: true,
      mode: 'single',
      flag: null,
    });
    expect(resolveTenancy({}, 'production')).toMatchObject({
      ok: true,
      mode: 'single',
      flag: { name: 'RELAY_TENANCY', value: false, source: 'default', graded: 'forced_off' },
    });
  });

  it('REQ-701: multi is read from the env under production and shown as an env-sourced row', () => {
    expect(resolveTenancy({ RELAY_TENANCY: 'multi' }, 'production')).toMatchObject({
      ok: true,
      mode: 'multi',
      flag: { name: 'RELAY_TENANCY', value: true, source: 'env' },
    });
  });

  it('REQ-701: graded refuses multi and an unknown mode is refused, naming the variable', () => {
    expect(resolveTenancy({ RELAY_TENANCY: 'multi' }, 'graded')).toEqual({
      ok: false,
      issues: [{ path: 'RELAY_TENANCY', message: 'multi needs RELAY_PROFILE=production' }],
    });
    expect(resolveTenancy({ RELAY_TENANCY: 'many' }, 'production')).toEqual({
      ok: false,
      issues: [{ path: 'RELAY_TENANCY', message: 'must be single or multi' }],
    });
  });
});

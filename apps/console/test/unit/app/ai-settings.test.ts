import { describe, expect, it } from 'vitest';
import {
  budgetDollars,
  budgetName,
  budgetUpdateOf,
  checkConnectionDraft,
  dollarsToMicros,
  sortBudgets,
  validApiKey,
} from '../../../src/app/ai-settings.js';

const at = '2026-12-01T00:00:00.000Z';

describe('REQ-438: AI settings helpers', () => {
  it('REQ-438: turns typed dollars into micro-dollars without floating point', () => {
    expect(dollarsToMicros('0.1')).toBe('100000');
    expect(dollarsToMicros('$1,250.50')).toBe('1250500000');
    expect(dollarsToMicros('0.000001')).toBe('1');
    expect(dollarsToMicros(' 12. ')).toBe('12000000');
    expect(dollarsToMicros('1000000000')).toBe('1000000000000000');
    expect(dollarsToMicros('1000000000.000001')).toBeNull();
    expect(dollarsToMicros('0.0000001')).toBeNull();
    expect(dollarsToMicros('-5')).toBeNull();
    expect(dollarsToMicros('1e3')).toBeNull();
    expect(dollarsToMicros('')).toBeNull();
    expect(dollarsToMicros('.5')).toBe('500000');
    expect(dollarsToMicros('$.')).toBeNull();
    expect(dollarsToMicros('1,2')).toBeNull();
    expect(dollarsToMicros('12,50.00')).toBeNull();
    expect(dollarsToMicros('1,000,000,000')).toBe('1000000000000000');
  });

  it('REQ-438: shows micro-dollars as exact dollars', () => {
    expect(budgetDollars('1250500000')).toBe('$1,250.50');
    expect(budgetDollars('1')).toBe('$0.000001');
    expect(budgetDollars('0')).toBe('$0.00');
    expect(budgetDollars('123456789012345678901234567890')).toMatch(
      /^\$123,456,789,012,345,678,901,234\.56789$/,
    );
  });

  it('REQ-438: builds the budget body the api takes, and names what is wrong first', () => {
    expect(budgetUpdateOf({ scope: 'workspace', workflowId: 'ignored', amount: '50' })).toEqual({
      ok: true,
      update: { scope: 'workspace', limit_micros: '50000000' },
    });
    expect(budgetUpdateOf({ scope: 'workflow', workflowId: ' wf_a ', amount: '5' })).toEqual({
      ok: true,
      update: { scope: 'workflow', workflow_id: 'wf_a', limit_micros: '5000000' },
    });
    expect(budgetUpdateOf({ scope: 'run', workflowId: '', amount: '0.25' })).toEqual({
      ok: true,
      update: { scope: 'run', limit_micros: '250000' },
    });
    expect(budgetUpdateOf({ scope: 'workflow', workflowId: '', amount: '5' })).toMatchObject({
      ok: false,
      field: 'workflow',
    });
    expect(budgetUpdateOf({ scope: 'run', workflowId: 'wf', amount: 'ten' })).toMatchObject({
      ok: false,
      field: 'amount',
    });
  });

  it('REQ-438: lists the workspace budget, then workflows, then run caps', () => {
    const budget = (scope: 'workspace' | 'workflow' | 'run', workflow_id: string | null) => ({
      scope,
      workflow_id,
      limit_micros: '1',
      spent_micros: null,
      updated_at: at,
      updated_by: null,
    });
    const sorted = sortBudgets([
      budget('run', 'wf_b'),
      budget('workflow', 'wf_b'),
      budget('run', null),
      budget('workspace', null),
      budget('workflow', 'wf_a'),
    ]);
    expect(sorted.map(budgetName)).toEqual([
      'Workspace monthly budget',
      'Monthly budget for wf_a',
      'Monthly budget for wf_b',
      'Cap on each run',
      'Cap on each run of wf_b',
    ]);
  });

  it('REQ-438: checks a connection draft as the api does', () => {
    const good = {
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      models: 'gpt-a\n gpt-b, gpt-c\n',
    };
    expect(checkConnectionDraft(good)).toEqual({ ok: true, models: ['gpt-a', 'gpt-b', 'gpt-c'] });
    expect(checkConnectionDraft({ ...good, provider: 'Open AI' })).toMatchObject({
      field: 'provider',
    });
    for (const baseUrl of [
      'http://api.example.com/v1',
      'https://user:pw@api.example.com/v1',
      'https://api.example.com/v1?x=1',
      'https://API.example.com/v1',
      'not a url',
    ])
      expect(checkConnectionDraft({ ...good, baseUrl })).toMatchObject({ field: 'baseUrl' });
    expect(checkConnectionDraft({ ...good, models: ' \n' })).toMatchObject({ field: 'models' });
    expect(checkConnectionDraft({ ...good, models: 'a\na' })).toMatchObject({
      message: 'List each model once.',
    });
    expect(checkConnectionDraft({ ...good, models: '-bad' })).toMatchObject({
      message: "-bad isn't a model name the gateway accepts.",
    });
    expect(validApiKey('sk-12345678')).toBe(true);
    expect(validApiKey('short')).toBe(false);
    expect(validApiKey('has a space in it')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  budgetDollars,
  budgetName,
  budgetUpdateOf,
  checkConnectionDraft,
  connectionHealthText,
  dataControlsText,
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

describe('connection health text (REQ-421)', () => {
  const closed = {
    state: 'closed' as const,
    consecutiveFailures: 0,
    retryInMs: null,
    window: { calls: 1, failures: 0, errorRate: 0, p95Ms: null },
  };
  it('REQ-421: names the breaker state first, then the last 5 minutes, in the singular where it fits', () => {
    expect(connectionHealthText(undefined, true)).toBe('No calls since the gateway started');
    expect(
      connectionHealthText(
        { ...closed, state: 'open', consecutiveFailures: 1, retryInMs: 200 },
        true,
      ),
    ).toBe('Skipped for 1 second after 1 failure in a row');
    expect(connectionHealthText({ ...closed, state: 'half_open' }, true)).toBe(
      "Trying one call to see if it's back",
    );
    expect(connectionHealthText(closed, true)).toBe('1 call, 0 failed (0%)');
    expect(
      connectionHealthText(
        { ...closed, window: { ...closed.window, calls: 0, errorRate: null } },
        true,
      ),
    ).toBe('No calls in the last 5 minutes');
  });

  it('REQ-421: with the breaker off, failures in a row still show and say nothing is skipped', () => {
    const failing = {
      ...closed,
      consecutiveFailures: 7,
      window: { calls: 7, failures: 7, errorRate: 1, p95Ms: 30_000 },
    };
    expect(connectionHealthText(failing, false)).toBe(
      '7 calls, 7 failed (100%), p95 30000 ms. 7 failures in a row; the breaker is off',
    );
    expect(connectionHealthText(failing, true)).toBe('7 calls, 7 failed (100%), p95 30000 ms');
  });

  it('REQ-421: an open breaker whose cool-down already ended says the next call tries again', () => {
    const open = { ...closed, state: 'open' as const, consecutiveFailures: 5 };
    for (const retryInMs of [0, null]) {
      expect(connectionHealthText({ ...open, retryInMs }, true)).toBe(
        'Skipped after 5 failures in a row; the next call will try it again',
      );
    }
  });

  it('REQ-421: a small error rate reads <1% rather than 0%', () => {
    expect(
      connectionHealthText(
        { ...closed, window: { calls: 400, failures: 1, errorRate: 0.0025, p95Ms: 120 } },
        true,
      ),
    ).toBe('400 calls, 1 failed (<1%), p95 120 ms');
  });
});

describe('REQ-420: connection data line', () => {
  it('REQ-420: says what the operator marked, and never guesses for a gateway that reports nothing', () => {
    expect(dataControlsText(undefined)).toBe('Not reported by the gateway');
    expect(dataControlsText({ region: 'us', zeroRetention: false, dataCollection: null })).toBe(
      'US region, may keep data',
    );
    expect(
      dataControlsText({ region: 'global', zeroRetention: true, dataCollection: 'deny' }),
    ).toBe('Global region, no data retention, no data collection');
  });
});

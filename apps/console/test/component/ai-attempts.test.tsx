// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiCallAttempt, Run } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

function call(n: 1 | 2, overrides: Partial<AiCallAttempt> = {}): AiCallAttempt {
  return {
    kind: 'ai_call',
    call: n,
    prompt_version: 'triage-v1',
    model_requested: 'mock-model',
    model_returned: 'mock-model',
    messages: [{ role: 'user', content: 'Classify this.' }],
    raw_text: '{"category":"question","priority":"low","summary":"ok"}',
    validation_errors: [],
    tokens: { prompt: 100, completion: 20 },
    finish_reason: 'stop',
    ...overrides,
  };
}

const bad = call(1, {
  raw_text: 'Sure! <script>alert(1)</script> {"category":"refund"}',
  validation_errors: ['/category must be equal to one of the allowed values'],
  tokens: { prompt: 120, completion: 30 },
});

function runWith(attempts: AiCallAttempt[], extra: Partial<Run> = {}): Run {
  const tokens = attempts.reduce(
    (t, a) => ({
      prompt: t.prompt + a.tokens.prompt,
      completion: t.completion + a.tokens.completion,
    }),
    { prompt: 0, completion: 0 },
  );
  return runOf('wf_support_triage', {
    ai_tokens_used: tokens.prompt + tokens.completion,
    steps: [stepOf({ step_seq: 1, node_id: 'classify', type: 'ai', attempts, tokens })],
    ...extra,
  });
}

async function openClassify(run: Run): Promise<void> {
  const user = userEvent.setup();
  renderConsole({ hash: '#/runs/run_1', routes: { 'GET /runs/run_1': () => json(200, run) } });
  await user.click(await screen.findByRole('button', { name: 'Show step 1, classify' }));
}

function fact(term: string, root: HTMLElement = document.body): string | null {
  // The run header's list comes first in the page, so the first match is the header's.
  const [dt] = within(root).getAllByText(term, { selector: 'dt' });
  return dt?.nextElementSibling?.textContent ?? null;
}

describe('AI attempts', () => {
  it('REQ-032: an ai step shows prompt and completion tokens and the run header shows the total', async () => {
    await openClassify(runWith([call(1)]));
    const step = screen.getByRole('region', { name: /Step 1: classify/ });
    expect(fact('AI tokens', step)).toBe('100 prompt + 20 completion = 120');
    expect(fact('AI tokens')).toBe('120');
  });

  it('REQ-032: a repaired step shows both calls with raw text, validation errors and tokens', async () => {
    await openClassify(runWith([bad, call(2)]));
    const first = screen.getByRole('region', { name: 'Call 1' });
    const repair = screen.getByRole('region', { name: 'Call 2 (repair)' });
    expect(
      within(first).getByRole('list', { name: 'Validation errors of call 1' }),
    ).toHaveTextContent('/category must be equal to one of the allowed values');
    expect(fact('Tokens', first)).toBe('120 prompt + 30 completion = 150');
    expect(within(repair).getByText('Output matched the schema.')).toBeInTheDocument();
    expect(fact('Tokens', repair)).toBe('100 prompt + 20 completion = 120');
    expect(screen.getByRole('group', { name: 'Raw text of call 2 (repair)' })).toHaveTextContent(
      '"category"',
    );
  });

  it('REQ-032: a step that failed ai_output_invalid shows both failed calls and the error', async () => {
    const run = runWith(
      [bad, call(2, { validation_errors: ['must have required property summary'] })],
      {
        status: 'failed',
        error: {
          code: 'ai_output_invalid',
          message: 'model output failed the schema twice',
          node_id: 'classify',
        },
      },
    );
    run.steps = run.steps.map((s) => ({
      ...s,
      status: 'failed',
      output: null,
      error: { code: 'ai_output_invalid', message: 'model output failed the schema twice' },
    }));
    await openClassify(run);
    expect(screen.getByRole('list', { name: 'Validation errors of call 1' })).toBeInTheDocument();
    expect(
      screen.getByRole('list', { name: 'Validation errors of call 2 (repair)' }),
    ).toHaveTextContent('summary');
    expect(screen.getByRole('group', { name: 'Error of step 1' })).toHaveTextContent(
      'ai_output_invalid',
    );
    expect(screen.getByRole('note', { name: 'Run error' })).toHaveTextContent('ai_output_invalid');
  });

  it('REQ-040: model text with markup renders as literal text and runs nothing', async () => {
    await openClassify(runWith([bad, call(2)]));
    const raw = screen.getByRole('group', { name: 'Raw text of call 1' });
    expect(raw).toHaveTextContent('<script>alert(1)</script>');
    expect(document.querySelector('script')).toBeNull();
  });

  it('REQ-551: a replayed answer says when and on which model it was recorded; a live one says nothing', async () => {
    const replayed = call(1, {
      model_returned: 'openai/gpt-6-luna',
      meta: { 'x-relay-recorded': 'Recorded on openai/gpt-6-luna, 2026-12-01' },
    });
    await openClassify(runWith([replayed]));
    expect(fact('Answer', screen.getByRole('region', { name: 'Call 1' }))).toBe(
      'Recorded on openai/gpt-6-luna, 2026-12-01 (a replay, no model was called)',
    );
  });

  it('REQ-551: a live answer has no recorded line', async () => {
    await openClassify(runWith([call(1)]));
    const first = screen.getByRole('region', { name: 'Call 1' });
    expect(within(first).queryByText('Answer', { selector: 'dt' })).toBeNull();
  });

  it('REQ-084: the run page with model calls open has no axe violations', async () => {
    await openClassify(runWith([bad, call(2)]));
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

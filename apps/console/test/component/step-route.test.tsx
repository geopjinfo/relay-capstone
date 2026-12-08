// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Step } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { StepInspector } from '../../src/components/step-inspector.js';
import { stepOf, workflowFor } from '../support/fixtures.js';

const base = workflowFor('wf_support_triage').definition;
const routed = { ...base, ai_routes: { classify: 'support-fast' } };

const classify: Step = stepOf({
  step_seq: 1,
  node_id: 'classify',
  type: 'ai',
  output: { category: 'refund_request', priority: 'high', summary: 's' },
  tokens: { prompt: 15, completion: 6 },
  attempts: [
    {
      kind: 'ai_call',
      call: 1,
      prompt_version: 'p1',
      model_requested: 'mock-small',
      model_returned: 'mock-small',
      messages: [{ role: 'user', content: 'classify' }],
      raw_text: '{"category":"refund_request","priority":"high","summary":"s"}',
      validation_errors: [],
      tokens: { prompt: 15, completion: 6 },
      finish_reason: 'stop',
    },
  ],
});

afterEach(() => {
  delete document.documentElement.dataset.view;
});

async function openAi(definition: typeof base): Promise<void> {
  const user = userEvent.setup();
  render(<StepInspector step={classify} definition={definition} steps={[classify]} />);
  await user.click(screen.getByRole('tab', { name: 'AI' }));
}

describe('REQ-426: an AI step names its route', () => {
  it('REQ-426: Simple view names the route and points to the models under Technical details', async () => {
    document.documentElement.dataset.view = 'simple';
    await openAi(routed);
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            'Route: support-fast. The models it tried are under Technical details.',
      ),
    ).toBeInTheDocument();
    const panel = screen.getByRole('tabpanel', { name: 'AI' });
    expect(within(panel).getByText('Technical details')).toBeInTheDocument();
    expect(within(panel).getAllByText(/mock-small/).length).toBeGreaterThan(0);
  });

  it('REQ-426: Developer view names the route beside the model calls it shows', async () => {
    await openAi(routed);
    expect(
      screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'Route: support-fast'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/under Technical details/)).not.toBeInTheDocument();
  });

  it('REQ-426: a step with no route in the run snapshot shows no route line', async () => {
    document.documentElement.dataset.view = 'simple';
    await openAi(base);
    expect(screen.queryByText(/^Route:/)).not.toBeInTheDocument();
  });
});

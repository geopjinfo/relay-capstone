// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Step } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { StepInspector } from '../../src/components/step-inspector.js';
import { axeViolations } from '../support/axe.js';
import { stepOf, workflowFor } from '../support/fixtures.js';

const definition = workflowFor('wf_support_triage').definition;
const ok = { category: 'refund_request', priority: 'high', summary: '<b>Wants</b> money back' };

const classify: Step = stepOf({
  step_seq: 1,
  node_id: 'classify',
  type: 'ai',
  output: ok,
  tokens: { prompt: 30, completion: 11 },
  attempts: [
    {
      kind: 'ai_call',
      call: 1,
      prompt_version: 'p1',
      model_requested: 'mock-small',
      model_returned: 'mock-small',
      messages: [{ role: 'user', content: 'classify' }],
      raw_text: '{"category":"refund","priority":"high","summary":"<b>Wants</b> money back"}',
      validation_errors: ['/category: must be equal to one of the allowed values'],
      tokens: { prompt: 15, completion: 5 },
      finish_reason: 'stop',
    },
    {
      kind: 'ai_call',
      call: 2,
      prompt_version: 'p1',
      model_requested: 'mock-small',
      model_returned: 'mock-small',
      messages: [{ role: 'user', content: 'repair' }],
      raw_text: JSON.stringify(ok),
      validation_errors: [],
      tokens: { prompt: 15, completion: 6 },
      finish_reason: 'stop',
    },
  ],
});
const steps = [
  classify,
  stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: true } }),
];

async function openAi(): Promise<HTMLElement> {
  const user = userEvent.setup();
  render(<StepInspector step={classify} definition={definition} steps={steps} />);
  await user.click(screen.getByRole('tab', { name: 'AI' }));
  return screen.getByRole('region', { name: 'AI decision' });
}

describe('AI decision card', () => {
  it('REQ-370: the AI tab opens with the first try, the choices and the way taken', async () => {
    const card = await openAi();
    expect(card).toHaveTextContent('Call 1 didn’t match the schema; the repair call did.');
    expect(within(card).getByRole('list', { name: 'Call 1 validation errors' })).toHaveTextContent(
      '/category: must be equal to one of the allowed values',
    );
    const choices = within(card).getByRole('table', { name: 'Choices' });
    expect(within(choices).getByRole('row', { name: /category/ })).toHaveTextContent(
      'refund_request',
    );
    expect(within(choices).getByRole('row', { name: /priority/ })).toHaveTextContent(
      'low, medium, high',
    );
    expect(card).toHaveTextContent('Step 2, route, read it: result true, went to refund_gate.');
    expect(await axeViolations(card)).toEqual([]);
  });

  it('REQ-370: the repair diff marks the changed field, and model text stays text', async () => {
    const card = await openAi();
    const diff = within(card).getByRole('table', { name: 'Repair: call 1 against call 2' });
    expect(within(diff).getByRole('rowheader', { name: /category.*changed/ })).toBeInTheDocument();
    expect(card.querySelector('b')).toBeNull();
    expect(within(card).getByLabelText('Final output of step 1')).toHaveTextContent(
      '<b>Wants</b> money back',
    );
    expect(card).toHaveTextContent('30 prompt + 11 completion = 41');
  });

  it('REQ-370: a step that isn’t AI has no card', () => {
    render(
      <StepInspector
        step={stepOf({
          step_seq: 2,
          node_id: 'route',
          type: 'condition',
          output: { result: true },
        })}
        definition={definition}
        steps={steps}
      />,
    );
    expect(screen.queryByRole('region', { name: 'AI decision' })).not.toBeInTheDocument();
  });
});

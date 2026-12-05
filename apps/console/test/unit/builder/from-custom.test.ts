import { describe, expect, it } from 'vitest';
import { fromCustom } from '../../../src/builder/ask-ai-composer.js';
import { instructionsProblem } from '../../../src/builder/composer.js';

describe('Moving a hand-written prompt into the composer (REQ-321)', () => {
  it('REQ-321: data becomes inputs and the text keeps each path as a pointer', () => {
    expect(
      fromCustom('Classify:\n{{trigger.body.message}}\nOrder {{trigger.body.order_id}} {{x}}', 't'),
    ).toEqual({
      instructions: 'Classify:\n[trigger.body.message]\nOrder [trigger.body.order_id] [data]',
      inputs: ['trigger.body.message', 'trigger.body.order_id'],
      tag: 't',
    });
  });

  it('REQ-321: no run of braces leaves a {{ in the instructions', () => {
    for (const text of ['a {{ b', 'a {{{ b', 'a {{{{ b', '{{{{{']) {
      expect(instructionsProblem(fromCustom(text, 't').instructions), text).toBeNull();
    }
  });
});

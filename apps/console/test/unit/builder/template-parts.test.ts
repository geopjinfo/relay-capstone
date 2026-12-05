import { describe, expect, it } from 'vitest';
import {
  hasTemplate,
  humanize,
  insertRef,
  readRef,
  removeRef,
  templateParts,
} from '../../../src/builder/template-parts.js';

describe('Template parts (REQ-319)', () => {
  it('REQ-319: splits text and references in order, with offsets of each reference', () => {
    const text = 'Order {{trigger.body.order_id}} is {{ nodes.classify.output.category }}.';
    expect(templateParts(text)).toEqual([
      { kind: 'text', text: 'Order ' },
      {
        kind: 'ref',
        raw: '{{trigger.body.order_id}}',
        start: 6,
        end: 31,
        ref: { kind: 'trigger', path: 'trigger.body.order_id', field: ['order_id'] },
      },
      { kind: 'text', text: ' is ' },
      {
        kind: 'ref',
        raw: '{{ nodes.classify.output.category }}',
        start: 35,
        end: 71,
        ref: {
          kind: 'node',
          path: 'nodes.classify.output.category',
          nodeId: 'classify',
          field: ['category'],
        },
      },
      { kind: 'text', text: '.' },
    ]);
    expect(templateParts('')).toEqual([]);
  });

  it('REQ-319: only trigger.body.* and nodes.<id>.output.* are data, as the resolver reads them', () => {
    expect(readRef('trigger.body')).toEqual({ kind: 'trigger', path: 'trigger.body', field: [] });
    expect(readRef('nodes.a.output')).toEqual({
      kind: 'node',
      path: 'nodes.a.output',
      nodeId: 'a',
      field: [],
    });
    for (const bad of [
      'trigger',
      'trigger.headers.x',
      'nodes.a',
      'nodes.a.input.x',
      'env.SECRET',
      'secrets.key',
      'trigger.body.a b',
      'trigger.body[0]',
      'trigger.body..x',
      'nodes.a.output.x | upper',
      '',
    ]) {
      expect(readRef(bad), bad).toEqual({ kind: 'not_data' });
    }
  });

  it('REQ-319: a reference spanning lines and an unclosed brace read as the engine reads them', () => {
    expect(templateParts('a {{trigger.body.x\n}} b').map((p) => p.kind)).toEqual([
      'text',
      'ref',
      'text',
    ]);
    expect(templateParts('a {{trigger.body.x')).toEqual([
      { kind: 'text', text: 'a {{trigger.body.x' },
    ]);
    expect(hasTemplate('a {{trigger.body.x')).toBe(true);
    expect(hasTemplate('plain')).toBe(false);
  });

  it('REQ-319: inserting replaces the selection and puts the caret after the reference', () => {
    expect(insertRef('Hi !', 3, 3, 'trigger.body.name')).toEqual({
      text: 'Hi {{trigger.body.name}}!',
      caret: 24,
    });
    expect(insertRef('Hi NAME!', 3, 7, 'trigger.body.name').text).toBe('Hi {{trigger.body.name}}!');
    // A caret past the end (the text changed under it) lands at the end.
    expect(insertRef('ab', 9, 12, 'trigger.body').text).toBe('ab{{trigger.body}}');
  });

  it('REQ-319: removing a reference takes out exactly it, and nothing when the text moved', () => {
    const text = 'x {{trigger.body.a}} y';
    const [, ref] = templateParts(text);
    if (ref?.kind !== 'ref') throw new Error('expected a reference');
    expect(removeRef(text, ref)).toBe('x  y');
    expect(removeRef(`!${text}`, ref)).toBe(`!${text}`);
  });

  it('REQ-319: keys read as words', () => {
    expect(humanize('order_id')).toBe('Order id');
    expect(humanize('customerEmail')).toBe('Customer email');
    expect(humanize('status')).toBe('Status');
    expect(humanize('__')).toBe('__');
  });
});

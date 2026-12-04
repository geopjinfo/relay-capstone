import { describe, expect, it } from 'vitest';
import type { CatalogNode } from '@relay/contract';
import {
  displayText,
  durationParts,
  formFields,
  parseField,
  unlistedParams,
  type FormField,
} from '../../../src/builder/param-form.js';

function node(
  type: string,
  properties: Record<string, unknown>,
  required: string[],
  ui: CatalogNode['ui'] = null,
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties, required, additionalProperties: false },
    templatable: [],
    output_schema: null,
    output_schema_param: null,
    ui,
  };
}

const ORDER = node(
  'order_action',
  {
    action: { type: 'string', enum: ['refund', 'replacement'] },
    order_id: { type: 'string', pattern: '\\S' },
    amount_usd: { type: 'number', minimum: 0, description: 'refund only' },
  },
  ['action', 'order_id'],
  {
    name: 'Act on an order',
    description: 'Refund or replace.',
    icon: 'package',
    category: 'app',
    fields: {
      action: {
        label: 'Action',
        widget: 'select',
        option_labels: { refund: 'Refund', replacement: 'Send a replacement' },
      },
      order_id: { label: 'Order', placeholder: 'ord_1001' },
      amount_usd: { label: 'Refund amount (USD)', widget: 'currency', help: 'Refunds only.' },
    },
  },
);

const DELAY = node('delay', { seconds: { type: 'number', minimum: 0, maximum: 2_592_000 } }, [
  'seconds',
]);
const DURATION: FormField = {
  key: 'seconds',
  label: 'Wait for',
  kind: 'duration',
  required: true,
  options: [],
  min: 0,
  max: 2_592_000,
};

function field(fields: readonly FormField[], key: string): FormField {
  const f = fields.find((x) => x.key === key);
  if (f === undefined) throw new Error(`no field ${key}`);
  return f;
}

describe('generated form model', () => {
  it('REQ-318: builds one field per param in schema order with overlay labels, help and widgets', () => {
    const fields = formFields(ORDER);
    expect(fields.map((f) => f.key)).toEqual(['action', 'order_id', 'amount_usd']);
    expect(field(fields, 'action')).toMatchObject({
      label: 'Action',
      kind: 'select',
      required: true,
      options: [
        { value: 'refund', label: 'Refund' },
        { value: 'replacement', label: 'Send a replacement' },
      ],
    });
    expect(field(fields, 'order_id')).toMatchObject({
      label: 'Order',
      kind: 'text',
      required: true,
      placeholder: 'ord_1001',
    });
    expect(field(fields, 'amount_usd')).toMatchObject({
      kind: 'currency',
      required: false,
      help: 'Refunds only.',
      min: 0,
    });
  });

  it('REQ-318: with no overlay, labels are the param names, help is the schema description and widgets follow the type', () => {
    const fields = formFields(
      node(
        'ext',
        {
          mode: { type: 'string', enum: ['a', 'b'] },
          count: { type: 'number', minimum: 0, description: 'how many' },
          body: { type: 'object' },
          note: { type: 'string' },
        },
        [],
      ),
    );
    expect(fields.map((f) => [f.key, f.label, f.kind])).toEqual([
      ['mode', 'mode', 'select'],
      ['count', 'count', 'number'],
      ['body', 'body', 'json'],
      ['note', 'note', 'text'],
    ]);
    expect(field(fields, 'mode').options).toEqual([
      { value: 'a', label: 'a' },
      { value: 'b', label: 'b' },
    ]);
    expect(field(fields, 'count').help).toBe('how many');
  });

  it('REQ-318: a widget that does not fit the schema type falls back to the type, and schema renders as JSON', () => {
    const fields = formFields(
      node('ext', { s: { type: 'string' }, o: { type: 'object' } }, ['s', 'o'], {
        name: 'Ext',
        description: 'x',
        icon: 'box',
        category: 'app',
        fields: {
          s: { label: 'S', widget: 'duration' },
          o: { label: 'O', widget: 'schema' },
        },
      }),
    );
    expect(field(fields, 's').kind).toBe('text');
    expect(field(fields, 'o').kind).toBe('json');
  });

  it('REQ-318: reads a malformed schema as no fields instead of throwing', () => {
    expect(formFields({ ...DELAY, params_schema: { type: 'object', properties: [] } })).toEqual([]);
    expect(formFields({ ...DELAY, params_schema: {} })).toEqual([]);
  });

  it('REQ-318: a required field left empty or blank is an error; an optional one is removed', () => {
    const fields = formFields(ORDER);
    expect(parseField(field(fields, 'order_id'), '  ')).toEqual({
      ok: false,
      message: 'Order is required.',
    });
    expect(parseField(field(fields, 'order_id'), 'ord_1')).toEqual({ ok: true, value: 'ord_1' });
    expect(parseField(field(fields, 'amount_usd'), '')).toEqual({ ok: true, value: undefined });
  });

  it('REQ-318: a select only takes one of its options', () => {
    const action = field(formFields(ORDER), 'action');
    expect(parseField(action, 'replacement')).toEqual({ ok: true, value: 'replacement' });
    expect(parseField(action, 'cancel')).toEqual({
      ok: false,
      message: 'Pick a value for Action.',
    });
  });

  it('REQ-318: numbers must be finite and inside the schema bounds', () => {
    const count: FormField = { ...DURATION, kind: 'number', label: 'Count', max: 10 };
    expect(parseField(count, '4.5')).toEqual({ ok: true, value: 4.5 });
    expect(parseField(count, 'four')).toEqual({ ok: false, message: 'Count must be a number.' });
    expect(parseField(count, '-1')).toEqual({ ok: false, message: 'Count must be at least 0.' });
    expect(parseField(count, '11')).toEqual({ ok: false, message: 'Count must be at most 10.' });
    expect(parseField(count, 'Infinity')).toEqual({
      ok: false,
      message: 'Count must be a number.',
    });
  });

  it('REQ-318: currency takes dollars and cents and stores a number', () => {
    const amount = field(formFields(ORDER), 'amount_usd');
    expect(parseField(amount, '$1,250.5')).toEqual({ ok: true, value: 1250.5 });
    expect(parseField(amount, '12.345')).toEqual({
      ok: false,
      message: 'Enter Refund amount (USD) in dollars and cents, like 12.50.',
    });
    expect(displayText(amount, 12.5)).toBe('12.50');
    expect(displayText(amount, 3)).toBe('3.00');
    expect(displayText(amount, 0.125)).toBe('0.125');
  });

  it('REQ-318: duration shows the largest whole unit and stores seconds', () => {
    expect(durationParts(90)).toEqual({ amount: '90', unit: 'seconds' });
    expect(durationParts(120)).toEqual({ amount: '2', unit: 'minutes' });
    expect(durationParts(7200)).toEqual({ amount: '2', unit: 'hours' });
    expect(durationParts(2_592_000)).toEqual({ amount: '30', unit: 'days' });
    expect(durationParts(undefined)).toEqual({ amount: '', unit: 'minutes' });
    expect(parseField(DURATION, '1.5', 'hours')).toEqual({ ok: true, value: 5400 });
    expect(parseField(DURATION, '31', 'days')).toEqual({
      ok: false,
      message: 'Wait for must be at most 30 days.',
    });
    expect(parseField(DURATION, '', 'minutes')).toEqual({
      ok: false,
      message: 'Wait for is required.',
    });
  });

  it('REQ-318: JSON fields take an object only', () => {
    const body: FormField = { ...DURATION, kind: 'json', label: 'Body', required: false };
    expect(parseField(body, '{"a": 1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseField(body, '[1]')).toEqual({
      ok: false,
      message: 'Body must be a JSON object, like {"key": "value"}.',
    });
    expect(parseField(body, '{bad')).toEqual({
      ok: false,
      message: 'Body must be a JSON object, like {"key": "value"}.',
    });
    expect(displayText(body, { a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it('REQ-318: lists params the catalog does not, so the panel can say publish refuses them', () => {
    expect(unlistedParams(ORDER, { action: 'refund', order_id: 'x', reason: 'y' })).toEqual([
      'reason',
    ]);
    expect(unlistedParams(ORDER, undefined)).toEqual([]);
  });
});

describe('generated form renderer stays in-house', () => {
  it('REQ-318: runs no schema engine: the console has no Ajv and the form model imports only types', async () => {
    const { readFile } = await import('node:fs/promises');
    const pkg = await readFile(new URL('../../../package.json', import.meta.url), 'utf8');
    expect(pkg).not.toMatch(/"ajv/);
    const src = await readFile(
      new URL('../../../src/builder/param-form.ts', import.meta.url),
      'utf8',
    );
    expect(src.match(/^import .*$/gm)).toEqual([
      "import type { CatalogFieldUi, CatalogNode } from '@relay/contract';",
    ]);
    expect(src).not.toMatch(/\beval\(|new Function\(/);
  });
});

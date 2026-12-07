import { describe, expect, it } from 'vitest';
import {
  createOperationDiffer,
  diffSpecs,
  importOpenApi,
  type ImportedSpec,
  type OperationDiff,
  type SpecDiff,
} from '../../src/index.js';

type Doc = Record<string, unknown>;

function spec(paths: Doc, schemas: Doc = {}): ImportedSpec {
  const result = importOpenApi(
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1' },
      paths,
      components: { schemas },
    }),
  );
  if (!result.ok) throw new Error(`refused: ${result.code} ${result.message}`);
  return result.spec;
}

const diff = (before: ImportedSpec, after: ImportedSpec): Promise<SpecDiff> =>
  diffSpecs(before, after);

function only(d: SpecDiff, id: string): OperationDiff {
  const found = d.changed.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no change for ${id}`);
  return found;
}

const getOrder = (output: unknown, extra: Doc = {}): Doc => ({
  '/orders/{id}': {
    get: {
      operationId: 'getOrder',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: {
        '200': { description: 'ok', content: { 'application/json': { schema: output } } },
      },
      ...extra,
    },
  },
});

const createOrder = (body: unknown): Doc => ({
  '/orders': {
    post: {
      operationId: 'createOrder',
      requestBody: { required: true, content: { 'application/json': { schema: body } } },
      responses: { '201': { description: 'made' } },
    },
  },
});

const Order = {
  type: 'object',
  required: ['id', 'status'],
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['open', 'paid'] },
    total: { type: 'integer', minimum: 0 },
  },
};

describe('diffSpecs', () => {
  it('REQ-495: the same spec twice has no changes', async () => {
    const s = spec(getOrder({ $ref: '#/components/schemas/Order' }), { Order });
    expect(await diff(s, s)).toEqual({ added: [], removed: [], changed: [], breaking: false });
  });

  it('REQ-495: lists added and removed operations by id, and a removal is breaking', async () => {
    const before = spec({ ...getOrder(Order), ...createOrder({ type: 'object' }) });
    const added = spec({
      ...getOrder(Order),
      ...createOrder({ type: 'object' }),
      '/refunds': { post: { operationId: 'refund', responses: { '200': { description: 'ok' } } } },
    });
    const grown = await diff(before, added);
    expect(grown.added).toEqual([
      { id: 'refund', name: 'refund', method: 'post', path: '/refunds' },
    ]);
    expect(grown.breaking).toBe(false);

    const shrunk = await diff(before, spec(getOrder(Order)));
    expect(shrunk.removed).toEqual([
      { id: 'createOrder', name: 'createOrder', method: 'post', path: '/orders' },
    ]);
    expect(shrunk.breaking).toBe(true);
  });

  it('REQ-495: a moved path or new method is a breaking endpoint change', async () => {
    const before = spec(getOrder(Order));
    const moved = spec({ '/v2/orders/{id}': getOrder(Order)['/orders/{id}'] });
    const c = only(await diff(before, moved), 'getOrder');
    expect(c.breaking).toBe(true);
    expect(c.changes[0]).toMatchObject({
      where: 'endpoint',
      kind: 'endpoint_changed',
      message: 'GET /orders/{id} is now GET /v2/orders/{id}',
    });
  });

  it('REQ-495: a new required request field breaks, a new optional one does not', async () => {
    const body = { type: 'object', properties: { sku: { type: 'string' } } };
    const before = spec(createOrder(body));
    const optional = await diff(
      before,
      spec(createOrder({ ...body, properties: { ...body.properties, note: { type: 'string' } } })),
    );
    expect(only(optional, 'createOrder')).toMatchObject({
      breaking: false,
      changes: [
        {
          where: 'params',
          pointer: '/properties/body/properties/note',
          kind: 'property_added',
          breaking: false,
        },
      ],
    });
    const required = await diff(
      before,
      spec(
        createOrder({
          ...body,
          required: ['qty'],
          properties: { ...body.properties, qty: { type: 'integer' } },
        }),
      ),
    );
    expect(only(required, 'createOrder')).toMatchObject({
      breaking: true,
      changes: [{ kind: 'property_added', message: 'body.qty is new and required' }],
    });
  });

  it('REQ-495: a field dropped from the output breaks, a field added to it does not', async () => {
    const before = spec(getOrder(Order));
    const dropped = await diff(
      before,
      spec(
        getOrder({
          ...Order,
          properties: { id: Order.properties.id, status: Order.properties.status },
        }),
      ),
    );
    expect(only(dropped, 'getOrder')).toMatchObject({
      breaking: true,
      changes: [
        {
          where: 'output',
          pointer: '/properties/total',
          kind: 'property_removed',
          message: 'total is no longer returned',
        },
      ],
    });
    const grown = await diff(
      before,
      spec(
        getOrder({ ...Order, properties: { ...Order.properties, currency: { type: 'string' } } }),
      ),
    );
    expect(only(grown, 'getOrder')).toMatchObject({ breaking: false });
  });

  it('REQ-495: enum and type changes break in the direction a step relies on', async () => {
    const before = spec(getOrder(Order));
    // A new status value can reach a branch that only knows open and paid.
    const widened = await diff(
      before,
      spec(
        getOrder({
          ...Order,
          properties: {
            ...Order.properties,
            status: { type: 'string', enum: ['open', 'paid', 'void'] },
          },
        }),
      ),
    );
    expect(only(widened, 'getOrder').changes).toEqual([
      {
        where: 'output',
        def: null,
        pointer: '/properties/status',
        kind: 'values_changed',
        breaking: true,
        message: 'status adds "void"',
      },
    ]);

    const params = { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } };
    const narrowed = await diff(
      spec(createOrder(params)),
      spec(createOrder({ type: 'object', properties: { mode: { type: 'string', enum: ['a'] } } })),
    );
    expect(only(narrowed, 'createOrder')).toMatchObject({
      breaking: true,
      changes: [{ kind: 'values_changed', message: 'body.mode no longer has "b"' }],
    });

    // integer is a number, so widening a request field's type keeps old values valid.
    const typed = await diff(
      spec(createOrder({ type: 'object', properties: { qty: { type: 'integer' } } })),
      spec(createOrder({ type: 'object', properties: { qty: { type: 'number' } } })),
    );
    expect(only(typed, 'createOrder')).toMatchObject({
      breaking: false,
      changes: [{ kind: 'type_changed', message: 'body.qty was integer, now number' }],
    });
  });

  it('REQ-495: tighter request bounds break, and required flips break per direction', async () => {
    const before = spec(getOrder(Order));
    const after = spec(
      getOrder({
        ...Order,
        required: ['id'],
        properties: { ...Order.properties, total: { type: 'integer', minimum: 1 } },
      }),
    );
    const c = only(await diff(before, after), 'getOrder');
    // status may now be missing from what comes back; a bigger minimum only narrows the output.
    expect(c.changes).toEqual([
      {
        where: 'output',
        def: null,
        pointer: '/properties/status',
        kind: 'required_changed',
        breaking: true,
        message: 'status is now optional',
      },
      {
        where: 'output',
        def: null,
        pointer: '/properties/total',
        kind: 'bound_changed',
        breaking: false,
        message: 'total minimum was 0, now 1',
      },
    ]);
  });

  it('REQ-495: a change inside a shared def is found through every operation that uses it', async () => {
    const paths = {
      ...getOrder({ $ref: '#/components/schemas/Order' }),
      '/orders': {
        get: {
          operationId: 'listOrders',
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'array', items: { $ref: '#/components/schemas/Order' } },
                },
              },
            },
          },
        },
      },
    };
    const before = spec(paths, { Order });
    const after = spec(paths, {
      Order: {
        ...Order,
        required: ['status'],
        properties: { status: Order.properties.status, total: Order.properties.total },
      },
    });
    const d = await diff(before, after);
    // Reported against the def under each operation, wherever the operation holds it.
    expect(
      d.changed.map((c) => [c.id, c.changes.map((x) => [x.def, x.pointer, x.message])]),
    ).toEqual([
      ['getOrder', [['Order', '/properties/id', 'Order.id is no longer returned']]],
      ['listOrders', [['Order', '/properties/id', 'Order.id is no longer returned']]],
    ]);
  });

  it('REQ-495: a self-referencing def is compared once and the walk ends', async () => {
    const Node = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
      },
    };
    const paths = getOrder({ $ref: '#/components/schemas/Node' });
    const after = spec(paths, {
      Node: { ...Node, properties: { ...Node.properties, name: { type: 'integer' } } },
    });
    const c = only(await diff(spec(paths, { Node }), after), 'getOrder');
    expect(c.changes).toEqual([
      {
        where: 'output',
        def: 'Node',
        pointer: '/properties/name',
        kind: 'type_changed',
        breaking: true,
        message: 'Node.name was string, now integer',
      },
    ]);
  });

  it('REQ-495: annotations alone are not a change, and deprecation is reported as non-breaking', async () => {
    const before = spec(getOrder(Order));
    const after = spec(
      getOrder({
        ...Order,
        description: 'An order',
        properties: {
          ...Order.properties,
          total: { ...Order.properties.total, title: 'Total', deprecated: true },
        },
      }),
    );
    expect(only(await diff(before, after), 'getOrder')).toMatchObject({
      breaking: false,
      changes: [{ kind: 'deprecated', message: 'total is now deprecated' }],
    });
  });

  it('REQ-495: a union that changes shape is flagged as breaking, since it is not checked', async () => {
    const before = spec(getOrder({ anyOf: [{ type: 'string' }, { type: 'integer' }] }));
    const after = spec(getOrder({ anyOf: [{ type: 'string' }] }));
    expect(only(await diff(before, after), 'getOrder')).toMatchObject({
      breaking: true,
      changes: [{ kind: 'composition_changed' }],
    });
  });
});

describe('createOperationDiffer', () => {
  const op = (output: unknown) => ({
    id: 'x',
    name: 'x',
    method: 'get' as const,
    path: '/x',
    params_schema: { type: 'object' },
    output_schema: output,
  });

  it('REQ-495: caps the changes listed and keeps breaking ones first', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`f${String(i)}`, { type: 'string' }]),
    );
    const differ = createOperationDiffer({ before: {}, after: {} }, { maxChangesPerOperation: 10 });
    const d = await differ.diff(
      op({ type: 'object', properties: { gone: { type: 'string' } } }),
      op({ type: 'object', properties: many }),
    );
    expect(d?.changes).toHaveLength(10);
    expect(d?.truncated).toBe(true);
    expect(d?.changes[0]).toMatchObject({ kind: 'property_removed', breaking: true });
  });

  it('REQ-495: past its comparison budget an operation is reported as not compared', async () => {
    const differ = createOperationDiffer({ before: {}, after: {} }, { maxComparisons: 3 });
    const deep = (n: number): unknown =>
      n === 0 ? { type: 'string' } : { type: 'object', properties: { a: deep(n - 1) } };
    const d = await differ.diff(op(deep(10)), op(deep(11)));
    expect(d).toMatchObject({
      breaking: true,
      changes: [{ kind: 'not_compared', breaking: true }],
    });
  });

  it('REQ-495: two identical operations give null', async () => {
    const differ = createOperationDiffer({ before: {}, after: {} });
    expect(await differ.diff(op({ type: 'string' }), op({ type: 'string' }))).toBeNull();
  });
});

describe('diffSpecs with cycles between defs', () => {
  it('REQ-495: a def reached only through a cycle is still reported for every operation that reaches it', async () => {
    const A = {
      type: 'object',
      properties: { size: { type: 'integer' }, c: { $ref: '#/components/schemas/C' } },
    };
    const C = { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } };
    const paths = {
      '/a': {
        get: {
          operationId: 'getA',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } },
            },
          },
        },
      },
      '/c': {
        get: {
          operationId: 'getC',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/C' } } },
            },
          },
        },
      },
    };
    const after = { ...A, properties: { ...A.properties, size: { type: 'string' } } };
    const d = await diffSpecs(spec(paths, { A, C }), spec(paths, { A: after, C }));
    expect(d.changed.map((c) => [c.id, c.changes.map((x) => [x.def, x.pointer])])).toEqual([
      ['getA', [['A', '/properties/size']]],
      ['getC', [['A', '/properties/size']]],
    ]);
  });
});

describe('createOperationDiffer listing cap', () => {
  it('REQ-495: stops listing changes past the whole-diff cap but still flags later operations', async () => {
    const differ = createOperationDiffer(
      { before: {}, after: {} },
      { maxChangesPerOperation: 5, maxChangesListed: 6 },
    );
    const op = (id: string, props: Record<string, unknown>) => ({
      id,
      name: id,
      method: 'get' as const,
      path: `/${id}`,
      params_schema: { type: 'object' },
      output_schema: { type: 'object', properties: props },
    });
    const before = { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } };
    const first = await differ.diff(op('x', before), op('x', {}));
    const second = await differ.diff(op('y', before), op('y', {}));
    const third = await differ.diff(op('z', before), op('z', {}));
    expect([first?.changes.length, second?.changes.length, third?.changes.length]).toEqual([
      3, 3, 0,
    ]);
    expect(third).toMatchObject({ breaking: true, truncated: true });
  });
});

describe('createOperationDiffer keyword coverage', () => {
  const op = (params: unknown, output: unknown = {}) => ({
    id: 'x',
    name: 'x',
    method: 'post' as const,
    path: '/x',
    params_schema: params,
    output_schema: output,
  });
  const changes = async (
    before: unknown,
    after: unknown,
    where: 'params' | 'output',
    defs: { before?: Record<string, unknown>; after?: Record<string, unknown> } = {},
  ) => {
    const differ = createOperationDiffer({ before: defs.before ?? {}, after: defs.after ?? {} });
    const d =
      where === 'params'
        ? await differ.diff(op(before), op(after))
        : await differ.diff(op({}, before), op({}, after));
    return (d?.changes ?? []).map((c) => [c.kind, c.breaking, c.message]);
  };

  it('REQ-495: a format added breaks what a step sends, and one dropped breaks what it reads', async () => {
    expect(
      await changes({ type: 'string' }, { type: 'string', format: 'email' }, 'params'),
    ).toEqual([['format_changed', true, 'the whole value format was none, now email']]);
    expect(await changes({ type: 'string', format: 'uuid' }, { type: 'string' }, 'output')).toEqual(
      [['format_changed', true, 'the whole value format was uuid, now none']],
    );
    expect(await changes({ type: 'string', format: 'uuid' }, { type: 'string' }, 'params')).toEqual(
      [['format_changed', false, 'the whole value format was uuid, now none']],
    );
  });

  it('REQ-495: closing an object breaks requests, and a dropped field breaks unless other names stay free', async () => {
    expect(
      await changes({ type: 'object' }, { type: 'object', additionalProperties: false }, 'params'),
    ).toEqual([
      ['closed_changed', true, "the whole value no longer allows properties it doesn't list"],
    ]);
    const props = { a: { type: 'integer' }, b: { type: 'string' } };
    const drop = async (rest: Record<string, unknown>) =>
      changes(
        { type: 'object', properties: props, ...rest },
        { type: 'object', properties: { b: props.b }, ...rest },
        'params',
      );
    expect(await drop({})).toEqual([['property_removed', false, 'a is no longer taken']]);
    expect(await drop({ additionalProperties: { type: 'string' } })).toEqual([
      ['property_removed', true, 'a is no longer taken'],
    ]);
    expect(await drop({ unevaluatedProperties: false })).toEqual([
      ['property_removed', true, 'a is no longer taken'],
    ]);
  });

  it('REQ-495: true and false schemas, items and additionalProperties schemas are compared', async () => {
    expect(
      await changes(
        { type: 'object', properties: { a: true } },
        { type: 'object', properties: { a: false } },
        'params',
      ),
    ).toEqual([['type_changed', true, 'a now accepts no value']]);
    expect(
      await changes(
        { type: 'array', items: { type: 'string' } },
        { type: 'array', items: { type: 'integer' } },
        'output',
      ),
    ).toEqual([['type_changed', true, '[] was string, now integer']]);
    expect(
      await changes(
        { type: 'object', additionalProperties: { type: 'integer' } },
        { type: 'object', additionalProperties: { type: 'number' } },
        'output',
      ),
    ).toEqual([['type_changed', true, '(additionalProperties) was integer, now number']]);
  });

  it('REQ-495: multipleOf is tighter only when the new value is a multiple of the old', async () => {
    const m = async (before: number, after: number, where: 'params' | 'output') =>
      (
        await changes(
          { type: 'integer', multipleOf: before },
          { type: 'integer', multipleOf: after },
          where,
        )
      )[0]?.[1];
    expect([await m(2, 4, 'params'), await m(2, 4, 'output')]).toEqual([true, false]);
    expect([await m(4, 2, 'params'), await m(4, 2, 'output')]).toEqual([false, true]);
    expect([await m(2, 3, 'params'), await m(2, 3, 'output')]).toEqual([true, true]);
    // A decimal ratio that floats can't hold exactly, and one too large to say anything.
    expect([await m(0.3, 0.1, 'params'), await m(0.3, 0.1, 'output')]).toEqual([false, true]);
    expect([await m(1e20, 3, 'params'), await m(1e20, 3, 'output')]).toEqual([true, true]);
  });

  it('REQ-495: a required name with no property schema that is dropped breaks what a step reads', async () => {
    expect(
      await changes({ type: 'object', required: ['a'] }, { type: 'object' }, 'output'),
    ).toEqual([['required_changed', true, 'a is now optional']]);
  });

  it('REQ-495: a const beside an enum narrows it to the const', async () => {
    expect(
      await changes(
        { type: 'string', enum: ['a', 'b'] },
        { type: 'string', enum: ['a', 'b'], const: 'a' },
        'params',
      ),
    ).toEqual([['values_changed', true, 'the whole value no longer has "b"']]);
  });

  it('REQ-495: a ref on one side is followed into its def, and a ref beside keywords is compared as both', async () => {
    const defs = {
      before: { A: { type: 'string' }, B: { type: 'string' } },
      after: { A: { type: 'integer' }, B: { type: 'string' } },
    };
    // One side a ref, the other inline.
    expect(await changes({ $ref: '#/$defs/B' }, { type: 'integer' }, 'output', defs)).toEqual([
      ['type_changed', true, 'B was string, now integer'],
    ]);
    // A 3.1 ref with siblings: the def's change and the sibling's change are both found.
    expect(
      await changes(
        { $ref: '#/$defs/A', minLength: 1 },
        { $ref: '#/$defs/A', minLength: 2 },
        'params',
        defs,
      ),
    ).toEqual([
      ['bound_changed', true, 'the whole value minLength was 1, now 2'],
      ['type_changed', true, 'A was string, now integer'],
    ]);
    // Repointing a ref with siblings compares the two defs.
    expect(
      await changes(
        { $ref: '#/$defs/B', minLength: 1 },
        { $ref: '#/$defs/A', minLength: 1 },
        'params',
        defs,
      ),
    ).toEqual([['type_changed', true, 'A was string, now integer']]);
  });

  it('REQ-495: defs that only point at each other end the walk instead of recursing forever', async () => {
    const defs = { before: { A: { $ref: '#/$defs/B' }, B: { $ref: '#/$defs/A' } }, after: {} };
    expect(await changes({ $ref: '#/$defs/A' }, { type: 'object' }, 'params', defs)).toEqual([
      [
        'composition_changed',
        true,
        "A refers to itself with no schema between; whether old values still fit isn't checked",
      ],
    ]);
  });

  it('REQ-495: work on large unknown keywords counts against the budget, so a hostile pair stops early', async () => {
    const big = {
      not: { enum: Array.from({ length: 1000 }, (_, i) => `${'x'.repeat(200)}${String(i)}`) },
    };
    const props = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => [`p${String(i)}`, { $ref: '#/$defs/Big' }]),
    );
    const bare = Object.fromEntries(Object.keys(props).map((k) => [k, {}]));
    const differ = createOperationDiffer({ before: { Big: big }, after: {} });
    const started = performance.now();
    const d = await differ.diff(
      op({}, { type: 'object', properties: props }),
      op({}, { type: 'object', properties: bare }),
    );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(d?.breaking).toBe(true);
  });
});

describe('createOperationDiffer on hostile shapes', () => {
  const op = (id: string, output: unknown) => ({
    id,
    name: id,
    method: 'get' as const,
    path: `/${id}`,
    params_schema: {},
    output_schema: output,
  });
  const ref = (name: string) => ({ $ref: `#/$defs/${name}` });

  it('REQ-495: a long chain of defs against inline schemas is walked once, without deep recursion', async () => {
    // D0 -> D1 -> ... -> D4999, each an object holding the next.
    const n = 5000;
    const before: Record<string, unknown> = {};
    for (let i = 0; i < n; i += 1)
      before[`D${String(i)}`] =
        i === n - 1
          ? { type: 'string' }
          : { type: 'object', properties: { next: ref(`D${String(i + 1)}`) } };
    const differ = createOperationDiffer({ before, after: {} });
    const started = performance.now();
    for (let i = 0; i < 400; i += 1)
      await differ.diff(op(`o${String(i)}`, ref('D0')), op(`o${String(i)}`, { type: 'object' }));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('REQ-495: a def that recurses through items or additionalProperties against an inline schema ends', async () => {
    const before = {
      A: { type: 'array', items: ref('A') },
      B: { type: 'object', additionalProperties: ref('B') },
    };
    const differ = createOperationDiffer({ before, after: {} });
    const a = await differ.diff(op('a', ref('A')), op('a', {}));
    const b = await differ.diff(op('b', ref('B')), op('b', { type: 'object' }));
    expect(a?.breaking).toBe(true);
    expect(b?.changes.map((c) => [c.def, c.kind])).toEqual([['B', 'type_changed']]);
  });

  it('REQ-495: property loops count against the budget, so a huge def against many inline schemas stops early', async () => {
    const props = Object.fromEntries(
      Array.from({ length: 150_000 }, (_, i) => [`p${String(i)}`, { type: 'string' }]),
    );
    const differ = createOperationDiffer({
      before: { Big: { type: 'object', properties: props } },
      after: {},
    });
    const started = performance.now();
    const results = [];
    for (let i = 0; i < 50; i += 1)
      results.push(
        await differ.diff(op(`o${String(i)}`, ref('Big')), op(`o${String(i)}`, { type: 'object' })),
      );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(results.at(-1)?.changes[0]?.kind).toBe('not_compared');
  });

  it('REQ-495: an inline schema rewritten as an equivalent ref with siblings is not a change', async () => {
    const defs = { before: {}, after: { S: { type: 'string' } } };
    const differ = createOperationDiffer(defs);
    expect(
      await differ.diff(
        op('x', { type: 'string', minLength: 1 }),
        op('x', { $ref: '#/$defs/S', minLength: 1 }),
      ),
    ).toBeNull();
  });

  it('REQ-495: a caller-given pause runs while a large diff works', async () => {
    const props = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [`p${String(i)}`, ref(`D${String(i)}`)]),
    );
    const defs = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [
        `D${String(i)}`,
        { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' } } },
      ]),
    );
    let pauses = 0;
    const differ = createOperationDiffer(
      { before: defs, after: defs },
      {
        pauseEvery: 100,
        pause: () => {
          pauses += 1;
          return Promise.resolve();
        },
      },
    );
    const same = { type: 'object', properties: props };
    expect(await differ.diff(op('x', same), op('x', same))).toBeNull();
    expect(pauses).toBeGreaterThan(5);
  });

  it('REQ-495: a megabyte-long property name is cut in pointers and messages, and its length is charged', async () => {
    const long = 'n'.repeat(1_000_000);
    const children = Object.fromEntries(
      Array.from({ length: 6000 }, (_, i) => [`c${String(i)}`, {}]),
    );
    const differ = createOperationDiffer({ before: {}, after: {} });
    const started = performance.now();
    const d = await differ.diff(
      op('x', { type: 'object', properties: { [long]: { type: 'object', properties: children } } }),
      op('x', { type: 'object', properties: { [long]: { type: 'object' } } }),
    );
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(d?.changes).toHaveLength(50);
    expect(d?.truncated).toBe(true);
    for (const c of d?.changes ?? []) {
      expect(c.pointer.length).toBeLessThan(400);
      expect(c.message.length).toBeLessThan(400);
    }
  });

  it('REQ-495: a ref beside items is not merged with a def that has prefixItems, so the change is found', async () => {
    const defs = {
      before: {},
      after: { P: { type: 'array', prefixItems: [{ type: 'string' }] } },
    };
    const differ = createOperationDiffer(defs);
    const d = await differ.diff(
      op('x', { type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'integer' } }),
      op('x', { $ref: '#/$defs/P', items: { type: 'integer' } }),
    );
    expect(d).not.toBeNull();
  });

  it('REQ-495: a deep place with a huge required list is worded only for the changes listed', async () => {
    let before: unknown = {
      type: 'object',
      required: Array.from({ length: 200_000 }, (_, i) => `r${String(i)}`),
    };
    let after: unknown = { type: 'object' };
    for (let i = 0; i < 63; i += 1) {
      const name = `${String(i)}${'k'.repeat(119)}`;
      before = { type: 'object', properties: { [name]: before } };
      after = { type: 'object', properties: { [name]: after } };
    }
    const differ = createOperationDiffer({ before: {}, after: {} });
    const started = performance.now();
    const d = await differ.diff(op('x', before), op('x', after));
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(d).toMatchObject({ breaking: true, truncated: true });
    expect(d?.changes).toHaveLength(50);
  });

  it('REQ-495: long enum values are cut in messages', async () => {
    const huge = 'v'.repeat(900_000);
    const differ = createOperationDiffer({ before: {}, after: {} });
    const d = await differ.diff(
      op('x', { type: 'string', enum: [huge, 'x'] }),
      op('x', { type: 'string', enum: ['x'] }),
    );
    expect(d?.changes[0]?.message.length).toBeLessThan(200);
  });

  it('REQ-495: wording the listed changes costs no budget, so a diff that runs out still answers', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `${String(i)}${'q'.repeat(6400)}`);
    const big = Object.fromEntries(
      Array.from({ length: 50_000 }, (_, i) => [`p${String(i)}`, { type: 'string' }]),
    );
    const differ = createOperationDiffer(
      {
        before: { Req: { type: 'object' }, Big: { type: 'object', properties: big } },
        after: { Req: { type: 'object', required: names }, Big: { type: 'object' } },
      },
      { maxComparisons: 30_000 },
    );
    const d = await differ.diff(
      op('x', { type: 'object', properties: { b: ref('Big'), r: ref('Req') } }),
      op('x', { type: 'object', properties: { b: ref('Big'), r: ref('Req') } }),
    );
    expect(d?.breaking).toBe(true);
  });

  it('REQ-495: a change to the security an operation accepts is breaking, and only compared when both sides know it', async () => {
    const differ = createOperationDiffer({ before: {}, after: {} });
    const withAuth = (security: unknown) => ({ ...op('x', {}), security });
    expect(await differ.diff(withAuth([['key']]), withAuth([['oauth']]))).toMatchObject({
      breaking: true,
      changes: [{ where: 'endpoint', kind: 'auth_changed', breaking: true }],
    });
    expect(await differ.diff(op('x', {}), withAuth([['oauth']]))).toBeNull();
  });
});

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

const diff = (before: ImportedSpec, after: ImportedSpec): SpecDiff => diffSpecs(before, after);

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
  it('REQ-495: the same spec twice has no changes', () => {
    const s = spec(getOrder({ $ref: '#/components/schemas/Order' }), { Order });
    expect(diff(s, s)).toEqual({ added: [], removed: [], changed: [], breaking: false });
  });

  it('REQ-495: lists added and removed operations by id, and a removal is breaking', () => {
    const before = spec({ ...getOrder(Order), ...createOrder({ type: 'object' }) });
    const added = spec({
      ...getOrder(Order),
      ...createOrder({ type: 'object' }),
      '/refunds': { post: { operationId: 'refund', responses: { '200': { description: 'ok' } } } },
    });
    const grown = diff(before, added);
    expect(grown.added).toEqual([
      { id: 'refund', name: 'refund', method: 'post', path: '/refunds' },
    ]);
    expect(grown.breaking).toBe(false);

    const shrunk = diff(before, spec(getOrder(Order)));
    expect(shrunk.removed).toEqual([
      { id: 'createOrder', name: 'createOrder', method: 'post', path: '/orders' },
    ]);
    expect(shrunk.breaking).toBe(true);
  });

  it('REQ-495: a moved path or new method is a breaking endpoint change', () => {
    const before = spec(getOrder(Order));
    const moved = spec({ '/v2/orders/{id}': getOrder(Order)['/orders/{id}'] });
    const c = only(diff(before, moved), 'getOrder');
    expect(c.breaking).toBe(true);
    expect(c.changes[0]).toMatchObject({
      where: 'endpoint',
      kind: 'endpoint_changed',
      message: 'GET /orders/{id} is now GET /v2/orders/{id}',
    });
  });

  it('REQ-495: a new required request field breaks, a new optional one does not', () => {
    const body = { type: 'object', properties: { sku: { type: 'string' } } };
    const before = spec(createOrder(body));
    const optional = diff(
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
    const required = diff(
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

  it('REQ-495: a field dropped from the output breaks, a field added to it does not', () => {
    const before = spec(getOrder(Order));
    const dropped = diff(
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
    const grown = diff(
      before,
      spec(
        getOrder({ ...Order, properties: { ...Order.properties, currency: { type: 'string' } } }),
      ),
    );
    expect(only(grown, 'getOrder')).toMatchObject({ breaking: false });
  });

  it('REQ-495: enum and type changes break in the direction a step relies on', () => {
    const before = spec(getOrder(Order));
    // A new status value can reach a branch that only knows open and paid.
    const widened = diff(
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
    const narrowed = diff(
      spec(createOrder(params)),
      spec(createOrder({ type: 'object', properties: { mode: { type: 'string', enum: ['a'] } } })),
    );
    expect(only(narrowed, 'createOrder')).toMatchObject({
      breaking: true,
      changes: [{ kind: 'values_changed', message: 'body.mode no longer has "b"' }],
    });

    // integer is a number, so widening a request field's type keeps old values valid.
    const typed = diff(
      spec(createOrder({ type: 'object', properties: { qty: { type: 'integer' } } })),
      spec(createOrder({ type: 'object', properties: { qty: { type: 'number' } } })),
    );
    expect(only(typed, 'createOrder')).toMatchObject({
      breaking: false,
      changes: [{ kind: 'type_changed', message: 'body.qty was integer, now number' }],
    });
  });

  it('REQ-495: tighter request bounds break, and required flips break per direction', () => {
    const before = spec(getOrder(Order));
    const after = spec(
      getOrder({
        ...Order,
        required: ['id'],
        properties: { ...Order.properties, total: { type: 'integer', minimum: 1 } },
      }),
    );
    const c = only(diff(before, after), 'getOrder');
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

  it('REQ-495: a change inside a shared def is found through every operation that uses it', () => {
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
    const d = diff(before, after);
    // Reported against the def under each operation, wherever the operation holds it.
    expect(
      d.changed.map((c) => [c.id, c.changes.map((x) => [x.def, x.pointer, x.message])]),
    ).toEqual([
      ['getOrder', [['Order', '/properties/id', 'Order.id is no longer returned']]],
      ['listOrders', [['Order', '/properties/id', 'Order.id is no longer returned']]],
    ]);
  });

  it('REQ-495: a self-referencing def is compared once and the walk ends', () => {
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
    const c = only(diff(spec(paths, { Node }), after), 'getOrder');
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

  it('REQ-495: annotations alone are not a change, and deprecation is reported as non-breaking', () => {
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
    expect(only(diff(before, after), 'getOrder')).toMatchObject({
      breaking: false,
      changes: [{ kind: 'deprecated', message: 'total is now deprecated' }],
    });
  });

  it('REQ-495: a union that changes shape is flagged as breaking, since it is not checked', () => {
    const before = spec(getOrder({ anyOf: [{ type: 'string' }, { type: 'integer' }] }));
    const after = spec(getOrder({ anyOf: [{ type: 'string' }] }));
    expect(only(diff(before, after), 'getOrder')).toMatchObject({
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

  it('REQ-495: caps the changes listed and keeps breaking ones first', () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`f${String(i)}`, { type: 'string' }]),
    );
    const differ = createOperationDiffer({ before: {}, after: {} }, { maxChangesPerOperation: 10 });
    const d = differ.diff(
      op({ type: 'object', properties: { gone: { type: 'string' } } }),
      op({ type: 'object', properties: many }),
    );
    expect(d?.changes).toHaveLength(10);
    expect(d?.truncated).toBe(true);
    expect(d?.changes[0]).toMatchObject({ kind: 'property_removed', breaking: true });
  });

  it('REQ-495: past its comparison budget an operation is reported as not compared', () => {
    const differ = createOperationDiffer({ before: {}, after: {} }, { maxComparisons: 3 });
    const deep = (n: number): unknown =>
      n === 0 ? { type: 'string' } : { type: 'object', properties: { a: deep(n - 1) } };
    const d = differ.diff(op(deep(10)), op(deep(11)));
    expect(d).toMatchObject({
      breaking: true,
      changes: [{ kind: 'not_compared', breaking: true }],
    });
  });

  it('REQ-495: two identical operations give null', () => {
    const differ = createOperationDiffer({ before: {}, after: {} });
    expect(differ.diff(op({ type: 'string' }), op({ type: 'string' }))).toBeNull();
  });
});

describe('diffSpecs with cycles between defs', () => {
  it('REQ-495: a def reached only through a cycle is still reported for every operation that reaches it', () => {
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
    const d = diffSpecs(spec(paths, { A, C }), spec(paths, { A: after, C }));
    expect(d.changed.map((c) => [c.id, c.changes.map((x) => [x.def, x.pointer])])).toEqual([
      ['getA', [['A', '/properties/size']]],
      ['getC', [['A', '/properties/size']]],
    ]);
  });
});

describe('createOperationDiffer listing cap', () => {
  it('REQ-495: stops listing changes past the whole-diff cap but still flags later operations', () => {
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
    const first = differ.diff(op('x', before), op('x', {}));
    const second = differ.diff(op('y', before), op('y', {}));
    const third = differ.diff(op('z', before), op('z', {}));
    expect([first?.changes.length, second?.changes.length, third?.changes.length]).toEqual([
      3, 3, 0,
    ]);
    expect(third).toMatchObject({ breaking: true, truncated: true });
  });
});

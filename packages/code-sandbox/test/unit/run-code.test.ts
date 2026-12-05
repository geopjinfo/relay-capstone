import { describe, expect, it } from 'vitest';
import {
  checkCode,
  runCode,
  MAX_OUTPUT_DEPTH,
  STOP_GRACE_MS,
  type CodeResult,
  type JsonValue,
} from '../../src/index.js';

// Each call starts a thread and loads the WASM module from TypeScript source under tsx.
const SLOW = 30_000;

async function run(
  body: string,
  input: JsonValue = {},
  extra: Omit<Parameters<typeof runCode>[0], 'source' | 'input' | 'language'> = {},
): Promise<CodeResult> {
  return runCode({ source: body, language: 'javascript', input, ...extra });
}

function errorOf(result: CodeResult) {
  if (result.ok) throw new Error(`expected a code_error, got ${JSON.stringify(result.output)}`);
  return result.error;
}

describe('runCode', () => {
  it(
    'REQ-497: returns the JSON value the step returns, from its input',
    { timeout: SLOW },
    async () => {
      const result = await run(
        'return { total: input.nodes.cart.items.reduce((a, b) => a + b, 0) };',
        {
          trigger: {},
          nodes: { cart: { items: [2, 3, 5] } },
        },
      );
      expect(result).toEqual({ ok: true, output: { total: 10 } });
    },
  );

  it('REQ-497: an input key named __proto__ stays a plain key', { timeout: SLOW }, async () => {
    const input: Record<string, JsonValue> = {};
    Object.defineProperty(input, '__proto__', { value: { x: 1 }, enumerable: true });
    const result = await run(
      'return [Object.keys(input), Object.getPrototypeOf(input) === Object.prototype];',
      input,
    );
    expect(result).toEqual({ ok: true, output: [['__proto__'], true] });
  });

  it(
    'REQ-497: stops while (true) {} at the time limit with a code_error',
    { timeout: SLOW },
    async () => {
      const started = performance.now();
      const error = errorOf(await run('while (true) {}', {}, { limits: { timeMs: 200 } }));
      expect(error).toMatchObject({ code: 'code_error', reason: 'time_limit' });
      expect(performance.now() - started).toBeLessThan(200 + 3_000);
    },
  );

  it(
    'REQ-497: refuses a 1 GB allocation with a memory_limit code_error',
    { timeout: SLOW },
    async () => {
      const error = errorOf(
        await run('const a = new Uint8Array(1024 * 1024 * 1024); return a.length;'),
      );
      expect(error).toMatchObject({ code: 'code_error', reason: 'memory_limit' });
    },
  );

  it('REQ-497: stops a step that grows memory piece by piece', { timeout: SLOW }, async () => {
    const error = errorOf(
      await run('const keep = []; for (;;) keep.push(new Uint8Array(1 << 20));'),
    );
    expect(error).toMatchObject({ code: 'code_error', reason: 'memory_limit' });
  });

  it(
    'REQ-497: typed array storage counts against the limit, and the host stays bounded',
    { timeout: SLOW },
    async () => {
      // 180 MB of typed arrays: QuickJS's own counter missed this storage before D-959.
      const big =
        'return [new Uint8Array(60e6), new Uint8Array(60e6), new Uint8Array(60e6)].length;';
      expect(errorOf(await run(big)).reason).toBe('memory_limit');
      const before = process.memoryUsage().rss;
      let peak = before;
      const sample = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 5);
      try {
        const error = errorOf(
          await run('const keep = []; for (;;) keep.push(new ArrayBuffer(1 << 20));'),
        );
        expect(error.reason).toBe('memory_limit');
      } finally {
        clearInterval(sample);
      }
      // The WASM heap stops at the limit plus headroom; before, this reached about 2 GB.
      expect(peak - before).toBeLessThan(400 * 1024 * 1024);
    },
  );

  it(
    'REQ-497: many small objects filling the heap are a memory_limit, not a thrown null',
    { timeout: SLOW },
    async () => {
      const error = errorOf(await run('const keep = []; for (;;) keep.push({ a: [1, 2, 3] });'));
      expect(error).toMatchObject({
        reason: 'memory_limit',
        message: 'The step ran out of memory',
      });
    },
  );

  it(
    'REQ-497: the highest memory limit a caller may set still runs a step',
    { timeout: SLOW },
    async () => {
      expect(await run('return 1;', {}, { limits: { memoryBytes: 1024 * 1024 * 1024 } })).toEqual({
        ok: true,
        output: 1,
      });
    },
  );

  it(
    'REQ-497: ends a step stuck in native work within its limit plus the grace',
    { timeout: SLOW },
    async () => {
      // String building near the memory cap spends its time inside QuickJS, where the interrupt
      // handler isn't polled; the host's backstop has to end it.
      const started = performance.now();
      const error = errorOf(
        await run('const keep = []; for (;;) keep.push("x".repeat(1 << 20) + keep.length);'),
      );
      expect(['memory_limit', 'time_limit']).toContain(error.reason);
      expect(performance.now() - started).toBeLessThan(1_000 + STOP_GRACE_MS + 3_000);
    },
  );

  it(
    'REQ-497: has no network, modules, process, timers or host functions',
    { timeout: SLOW },
    async () => {
      const probe = await run(
        `return ['fetch', 'require', 'process', 'setTimeout', 'setInterval', 'queueMicrotask',
        'XMLHttpRequest', 'WebSocket', 'console', 'std', 'os', 'Deno', 'Bun']
        .filter((name) => typeof globalThis[name] !== 'undefined');`,
      );
      expect(probe).toEqual({ ok: true, output: [] });
      const fetchCall = errorOf(await run("return fetch('http://169.254.169.254/');"));
      expect(fetchCall).toMatchObject({ reason: 'thrown' });
      expect(fetchCall.message).toMatch(/fetch/);
      // No module loader is set, so import() can only hand back a promise the step can't return.
      expect(errorOf(await run("return import('node:fs');"))).toMatchObject({
        reason: 'invalid_output',
      });
      expect(errorOf(await run("import fs from 'node:fs'; return 1;"))).toMatchObject({
        reason: 'syntax',
      });
    },
  );

  it(
    'REQ-497: with no seed, Date is not defined and Math.random throws',
    { timeout: SLOW },
    async () => {
      expect(await run('return typeof Date;')).toEqual({ ok: true, output: 'undefined' });
      expect(errorOf(await run('return Date.now();')).reason).toBe('thrown');
      const random = errorOf(await run('return Math.random();'));
      expect(random.message).toMatch(/Math\.random is off/);
      expect(errorOf(await run('Math.random = () => 4; return Math.random();')).reason).toBe(
        'thrown',
      );
    },
  );

  it(
    'REQ-497: a seeded step reads a fixed clock and repeatable random',
    { timeout: SLOW },
    async () => {
      const seed = { clock: Date.UTC(2026, 0, 2, 3, 4, 5), random: 42 };
      const body = 'return [Date.now(), new Date().toISOString(), Math.random(), Math.random()];';
      const first = await run(body, {}, { seed });
      const second = await run(body, {}, { seed });
      expect(first).toEqual(second);
      if (!first.ok) throw new Error('seeded run failed');
      expect(first.output).toEqual([
        seed.clock,
        '2026-01-02T03:04:05.000Z',
        expect.any(Number),
        expect.any(Number),
      ]);
      const other = await run(body, {}, { seed: { ...seed, random: 43 } });
      expect(other).not.toEqual(first);
    },
  );

  it('REQ-497: refuses output over the size limit', { timeout: SLOW }, async () => {
    const error = errorOf(await run("return 'x'.repeat(300 * 1024);"));
    expect(error).toMatchObject({ code: 'code_error', reason: 'output_limit' });
    expect(
      await run("return 'x'.repeat(1000);", {}, { limits: { outputBytes: 1002 } }),
    ).toMatchObject({ ok: true });
  });

  it(
    'REQ-497: a thrown error carries its message and the guest stack',
    { timeout: SLOW },
    async () => {
      const error = errorOf(
        await run('\nfunction check(v) {\n  throw new Error("bad total " + v);\n}\ncheck(7);'),
      );
      expect(error).toMatchObject({
        code: 'code_error',
        reason: 'thrown',
        message: 'Error: bad total 7',
      });
      expect(error.stack).toMatch(/check/);
      expect(error.stack).toMatch(/step\.js:3/);
    },
  );

  it('REQ-497: caps message and stack at 4 KB', { timeout: SLOW }, async () => {
    const error = errorOf(await run("throw new Error('m'.repeat(20000));"));
    expect(error.message.length).toBeLessThanOrEqual(4096);
    expect((error.stack ?? '').length).toBeLessThanOrEqual(4096);
  });

  it(
    'REQ-497: a syntax error, undefined, a promise or a function is a code_error',
    { timeout: SLOW },
    async () => {
      expect(errorOf(await run('return {'))).toMatchObject({ reason: 'syntax' });
      expect(errorOf(await run('return;'))).toMatchObject({ reason: 'invalid_output' });
      expect(errorOf(await run('return Promise.resolve(1);'))).toMatchObject({
        reason: 'invalid_output',
      });
      expect(errorOf(await run('return () => 1;'))).toMatchObject({ reason: 'invalid_output' });
    },
  );

  it(
    'REQ-497: a runaway call does not stop a normal call beside it',
    { timeout: SLOW },
    async () => {
      const [runaway, normal] = await Promise.all([
        run('while (true) {}', {}, { limits: { timeMs: 1_000 } }),
        run('return input.n * 2;', { n: 21 }),
      ]);
      expect(errorOf(runaway).reason).toBe('time_limit');
      expect(normal).toEqual({ ok: true, output: 42 });
    },
  );
});

describe('runCode against hostile output and errors', () => {
  it(
    'REQ-497: refuses deep output as a code_error without touching the host stack',
    { timeout: SLOW },
    async () => {
      const deep = errorOf(
        await run('let a = []; for (let i = 0; i < 5000; i++) a = [a]; return a;'),
      );
      expect(deep).toMatchObject({ code: 'code_error', reason: 'invalid_output' });
      const ok = await run(
        `let a = 1; for (let i = 1; i < ${String(MAX_OUTPUT_DEPTH)}; i++) a = [a]; return a;`,
      );
      expect(ok.ok).toBe(true);
    },
  );

  it('REQ-497: an output key named __proto__ stays a plain key', { timeout: SLOW }, async () => {
    const result = await run('return JSON.parse(\'{"__proto__":{"isAdmin":true},"a":1}\');');
    if (!result.ok) throw new Error(result.error.message);
    expect(Object.keys(result.output ?? {})).toEqual(['__proto__', 'a']);
    expect(Object.getPrototypeOf(result.output)).toBe(Object.prototype);
  });

  it(
    'REQ-497: counts output in UTF-8 bytes, in the guest and in the host',
    { timeout: SLOW },
    async () => {
      const units = errorOf(await run("return 'x'.repeat(28 * 1024 * 1024);"));
      expect(units).toMatchObject({ reason: 'output_limit' });
      const bytes = errorOf(await run("return '\u20ac'.repeat(100 * 1024);"));
      expect(bytes).toMatchObject({ reason: 'output_limit' });
      expect(bytes.message).toMatch(/bytes of JSON/);
    },
  );

  it(
    'REQ-497: a step that ends past its time limit in native code is a time_limit',
    { timeout: SLOW },
    async () => {
      const error = errorOf(
        await run("return new Array(5e7).join('x').length;", {}, { limits: { timeMs: 100 } }),
      );
      expect(error.reason).toBe('time_limit');
    },
  );

  it('REQ-497: the step cannot pick its own failure reason', { timeout: SLOW }, async () => {
    expect(errorOf(await run('throw Promise.resolve(1);')).reason).toBe('thrown');
    expect(errorOf(await run("throw new TypeError('The step returned undefined');")).reason).toBe(
      'thrown',
    );
    // A throw from the step's own toJSON or then happens while its output is read, but it's
    // still the step's throw, not a refusal of the output.
    const junk = "return { toJSON() { throw new TypeError('The step returned junk'); } };";
    expect(errorOf(await run(junk)).reason).toBe('thrown');
    const thenable = "return { get then() { throw new TypeError('The step returned junk'); } };";
    expect(errorOf(await run(thenable)).reason).toBe('thrown');
  });

  it(
    'REQ-497: a throw after a long native call past the limit is a time_limit',
    { timeout: SLOW },
    async () => {
      const error = errorOf(
        await run(
          "new Array(1e7).join('x'); throw new Error('boom');",
          {},
          {
            limits: { timeMs: 50 },
          },
        ),
      );
      // The guest's own label, not the host backstop's "did not stop" a second later.
      expect(error).toMatchObject({
        reason: 'time_limit',
        message: 'The step ran past its 50 ms limit',
      });
    },
  );

  it('REQ-497: input with no JSON form is a caller error, not a step failure', async () => {
    await expect(
      runCode({ source: 'return 1;', language: 'javascript', input: undefined }),
    ).rejects.toThrow(TypeError);
  });

  it('REQ-497: caps message and stack at 4 KB of UTF-8', { timeout: SLOW }, async () => {
    const error = errorOf(await run("throw new Error('\u20ac'.repeat(5000));"));
    expect(Buffer.byteLength(error.message)).toBeLessThanOrEqual(4096);
    expect(error.message.endsWith('\u20ac')).toBe(true);
  });

  it(
    'REQ-497: takes a seeded clock before 1970 and refuses bad limits',
    { timeout: SLOW },
    async () => {
      expect(await run('return Date.now();', {}, { seed: { clock: -1000, random: 1 } })).toEqual({
        ok: true,
        output: -1000,
      });
      await expect(run('return 1;', {}, { limits: { timeMs: 2 ** 31 } })).rejects.toThrow(
        RangeError,
      );
      await expect(run('return 1;', {}, { limits: { memoryBytes: 0 } })).rejects.toThrow(
        RangeError,
      );
    },
  );
});

describe('TypeScript steps', () => {
  it('REQ-497: strips TypeScript types and keeps line numbers', { timeout: SLOW }, async () => {
    const error = errorOf(
      await runCode({
        source:
          'interface Item { price: number }\nconst items: Item[] = input.items;\nthrow new Error(String(items.length as number));',
        language: 'typescript',
        input: { items: [{ price: 1 }] },
      }),
    );
    expect(error.message).toBe('Error: 1');
    expect(error.stack).toMatch(/step\.js:3/);
  });

  it('REQ-497: refuses TypeScript-only syntax with a code_error', { timeout: SLOW }, async () => {
    const result = await runCode({
      source: 'enum Color { Red }\nreturn Color.Red;',
      language: 'typescript',
      input: {},
    });
    expect(errorOf(result)).toMatchObject({ code: 'code_error', reason: 'syntax' });
  });
});

describe('checkCode', () => {
  it('REQ-497: compiles without running, and names a syntax error', { timeout: SLOW }, async () => {
    // A loop that never ends proves the body isn't called.
    expect(await checkCode('while (true) {}', 'javascript')).toBeNull();
    expect(await checkCode('const n: number = input.n; return { n };', 'typescript')).toBeNull();
    expect(await checkCode('return { total: ;', 'javascript')).toMatchObject({ reason: 'syntax' });
    expect(await checkCode('enum A { B } return 1;', 'typescript')).toMatchObject({
      reason: 'syntax',
    });
  });

  it(
    'REQ-497: a source that closes its wrapper early runs nothing at check time',
    { timeout: SLOW },
    async () => {
      const started = performance.now();
      expect(await checkCode('}); while (true) {} (function () {', 'javascript')).toBeNull();
      expect(
        await checkCode('}); throw new Error("ran"); (function () {', 'javascript'),
      ).toBeNull();
      // Two thread starts, nowhere near the 1 s a running loop would take each.
      expect(performance.now() - started).toBeLessThan(1_500);
    },
  );

  it(
    'REQ-497: deeply nested TypeScript fails on its own and leaves later checks working',
    { timeout: SLOW },
    async () => {
      // Deep enough to break Node's type stripper for the rest of its process (D-957).
      const hostile = 'return ' + '['.repeat(5000) + ']'.repeat(5000) + ';';
      expect(await checkCode(hostile, 'typescript')).not.toBeNull();
      expect(await checkCode('return 1 as number;', 'typescript')).toBeNull();
      const run = await runCode({
        source: 'return 2 as number;',
        language: 'typescript',
        input: {},
      });
      expect(run).toEqual({ ok: true, output: 2 });
    },
  );
});

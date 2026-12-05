import { parentPort, workerData } from 'node:worker_threads';
import * as releaseSync from '@jitl/quickjs-wasmfile-release-sync';
import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSSyncVariant,
} from 'quickjs-emscripten-core';
import {
  codeError,
  type CodeError,
  type GuestJob,
  type GuestMessage,
  type GuestReply,
} from './protocol.js';
import { prepareSource } from './prepare-source.js';

// QuickJS needs some native stack of its own; deep recursion fails as a thrown RangeError.
const STACK_BYTES = 512 * 1024;
// Room past the step's own limit for QuickJS's runtime and stack, plus allocator slack: the heap
// may reach twice the limit, since a growing string or buffer briefly holds its old and new copy.
const WASM_HEADROOM_BYTES = 32 * 1024 * 1024;
const WASM_PAGE_BYTES = 64 * 1024;
// The module declares at most 2 GB of memory; an import asking for more fails to link.
const WASM_MAX_PAGES = 32_768;
// A heap this close to its ceiling means the failure was an allocation, whatever QuickJS called it.
const HEAP_FULL_SLACK_BYTES = 4 * 1024 * 1024;

const port = parentPort;
if (port === null) throw new Error('The code sandbox guest must run in a worker thread');
const send = (message: GuestMessage): void => {
  port.postMessage(message);
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The package's types describe its CJS build, where `default` is the whole module; at run time the
 * ESM namespace's `default` is the variant itself. Checked, so a packaging change fails loudly.
 */
function isSyncVariant(value: unknown): value is QuickJSSyncVariant {
  return (
    isRecord(value) &&
    value.type === 'sync' &&
    typeof value.importFFI === 'function' &&
    typeof value.importModuleLoader === 'function'
  );
}

/** The host builds the job, but the thread boundary is still a boundary: check it once. */
function parseJob(data: unknown): GuestJob {
  if (!isRecord(data)) throw new Error('code sandbox job is not an object');
  const { source, language, checkOnly, inputJson, seed, limits } = data;
  if (
    typeof source !== 'string' ||
    (language !== 'javascript' && language !== 'typescript') ||
    typeof checkOnly !== 'boolean' ||
    typeof inputJson !== 'string' ||
    !isRecord(limits)
  ) {
    throw new Error('code sandbox job is malformed');
  }
  const { memoryBytes, timeMs, outputBytes } = limits;
  if (!isCount(memoryBytes) || !isCount(timeMs) || !isCount(outputBytes)) {
    throw new Error('code sandbox limits are malformed');
  }
  let parsedSeed: GuestJob['seed'] = null;
  if (seed !== null) {
    if (
      !isRecord(seed) ||
      typeof seed.clock !== 'number' ||
      !Number.isSafeInteger(seed.clock) ||
      !isCount(seed.random) ||
      seed.random > 0xffffffff
    ) {
      throw new Error('code sandbox seed is malformed');
    }
    parsedSeed = { clock: seed.clock, random: seed.random };
  }
  return {
    source,
    language,
    checkOnly,
    inputJson,
    seed: parsedSeed,
    limits: { memoryBytes, timeMs, outputBytes },
  };
}

/**
 * Runs before the step's code. `finish` keeps its own copy of JSON.stringify, so the step can't
 * swap it out; the random seed is a checked integer, so it is safe to print into the source.
 * `finish` returns its refusals as `{ refused }` rather than throwing them, so a step's own
 * `toJSON` or `then` that throws can't pass for one (it reports `thrown`).
 */
function prelude(randomSeed: number | null): string {
  const random =
    randomSeed === null
      ? `function random() { throw new Error('Math.random is off; give the step a seeded random'); }`
      : `let state = ${String(randomSeed)} >>> 0;
         function random() {
           state = (state + 0x6d2b79f5) >>> 0;
           let t = state;
           t = Math.imul(t ^ (t >>> 15), t | 1);
           t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
           return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
         }`;
  return `(function () {
    'use strict';
    ${random}
    Object.defineProperty(Math, 'random', { value: random, writable: false, configurable: false });
    const stringify = JSON.stringify;
    return function finish(value) {
      if (value === undefined) return { refused: 'The step returned undefined; return a JSON value' };
      if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
        return { refused: 'The step returned a promise; code steps run synchronously' };
      }
      const text = stringify(value);
      if (typeof text !== 'string') return { refused: 'The step returned a value JSON cannot carry' };
      return text;
    };
  })()`;
}

type Stage = 'compile' | 'run';

function describeError(context: QuickJSContext, handle: QuickJSHandle, stage: Stage): CodeError {
  const dumped: unknown = context.dump(handle);
  // dump() already releases some handles (a thrown promise, for one).
  if (handle.alive) handle.dispose();
  const name = isRecord(dumped) && typeof dumped.name === 'string' ? dumped.name : 'Error';
  const message =
    isRecord(dumped) && typeof dumped.message === 'string' ? dumped.message : String(dumped);
  const stack = isRecord(dumped) && typeof dumped.stack === 'string' ? dumped.stack : null;
  // QuickJS's own refusal; a step can throw the same InternalError itself, which only changes
  // the reason it reports, since every code_error fails the step the same way (D-951).
  if (name === 'InternalError' && message === 'out of memory') {
    return codeError('memory_limit', 'The step ran out of memory');
  }
  if (stage === 'compile' && name === 'SyntaxError') {
    return codeError('syntax', `${name}: ${message}`, stack);
  }
  return codeError('thrown', `${name}: ${message}`, stack);
}

async function run(job: GuestJob): Promise<GuestReply> {
  // Node's type stripper can break for the rest of its process on hostile input, so it runs
  // here, in a thread that ends with this call, never in the api or worker thread (D-957).
  const prepared = prepareSource(job.source, job.language);
  if (!prepared.ok) return prepared;
  if (job.seed !== null) {
    // The WASM build reads the wall clock through this realm's Date.now, and this thread runs
    // nothing else, so pinning it here pins every clock read the guest can make.
    const clock = job.seed.clock;
    Date.now = () => clock;
  }
  // setMemoryLimit alone let ArrayBuffer storage grow the WASM heap to 2 GB (D-959), so the heap
  // itself gets a ceiling: past it, allocation fails inside QuickJS as out of memory.
  const maxPages = Math.min(
    WASM_MAX_PAGES,
    Math.ceil((2 * job.limits.memoryBytes + WASM_HEADROOM_BYTES) / WASM_PAGE_BYTES),
  );
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: maxPages });
  // QuickJS's counter can't see allocator overhead, so many small objects can fill the heap
  // before its 64 MB limit trips; the failure then surfaces as a bare thrown null.
  const heapFull = (): boolean =>
    wasmMemory.buffer.byteLength >= maxPages * WASM_PAGE_BYTES - HEAP_FULL_SLACK_BYTES;
  const base: unknown = releaseSync.default;
  if (!isSyncVariant(base)) throw new Error('the QuickJS release-sync build is not where expected');
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(base, { wasmMemory }));
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(job.limits.memoryBytes);
  runtime.setMaxStackSize(STACK_BYTES);
  let timedOut = false;
  let deadline = Number.POSITIVE_INFINITY;
  runtime.setInterruptHandler(() => {
    if (performance.now() <= deadline) return false;
    timedOut = true;
    return true;
  });
  // With no seed there is no Date at all, so a clock read fails loudly instead of varying.
  const context = runtime.newContext({
    intrinsics: { ...DefaultIntrinsics, Date: job.seed !== null },
  });

  const finish = context.evalCode(prelude(job.seed?.random ?? null), 'relay:prelude');
  if (finish.error !== undefined)
    return { ok: false, error: describeError(context, finish.error, 'compile') };

  const overTime = (): GuestReply => ({
    ok: false,
    error: codeError('time_limit', `The step ran past its ${String(job.limits.timeMs)} ms limit`),
  });
  // A long native call isn't interrupted, so a step can pass the deadline and then throw; an
  // out-of-memory error still names memory, the limit it actually hit.
  const outOfMemory = codeError('memory_limit', 'The step ran out of memory');
  const fail = (error: CodeError): GuestReply => {
    if (error.reason === 'memory_limit' || heapFull()) return { ok: false, error: outOfMemory };
    return timedOut || performance.now() > deadline ? overTime() : { ok: false, error };
  };

  // The host's stop timer starts here, so start-up under load can't count against the step.
  send({ type: 'started' });
  deadline = performance.now() + job.limits.timeMs;

  // JSON.parse, not an object literal, so an input key named __proto__ stays a plain key.
  const parse = context.evalCode('JSON.parse', 'relay:input');
  if (parse.error !== undefined) return fail(describeError(context, parse.error, 'run'));
  const input = context.callFunction(
    parse.value,
    context.undefined,
    context.newString(job.inputJson),
  );
  if (input.error !== undefined) return fail(describeError(context, input.error, 'run'));
  // compileOnly stops at bytecode: a source that closes the wrapper early runs nothing here.
  const fn = context.evalCode(prepared.source, 'step.js', { compileOnly: job.checkOnly });
  if (fn.error !== undefined) return fail(describeError(context, fn.error, 'compile'));
  if (job.checkOnly) return { ok: true, outputJson: 'null' };
  const result = context.callFunction(fn.value, context.undefined, input.value);
  if (result.error !== undefined) return fail(describeError(context, result.error, 'run'));
  const text = context.callFunction(finish.value, context.undefined, result.value);
  if (text.error !== undefined) return fail(describeError(context, text.error, 'run'));
  if (context.typeof(text.value) !== 'string') {
    const refused = context.getString(context.getProp(text.value, 'refused'));
    return fail(codeError('invalid_output', `TypeError: ${refused}`));
  }
  // One long native call (a join, say) isn't interrupted, so it can end past the deadline.
  if (performance.now() > deadline) return overTime();
  // Refuse here, before the text is copied out: UTF-8 is never shorter than its UTF-16 length,
  // so this only catches outputs the host would refuse anyway (it checks the exact bytes).
  const units = context.getNumber(context.getProp(text.value, 'length'));
  if (units > job.limits.outputBytes) {
    return {
      ok: false,
      error: codeError(
        'output_limit',
        `The step's output is over ${String(job.limits.outputBytes)} bytes`,
      ),
    };
  }
  // The host terminates this thread on reply, so the handles are never disposed one by one.
  return { ok: true, outputJson: context.getString(text.value) };
}

let reply: GuestReply;
try {
  reply = await run(parseJob(workerData));
} catch (err) {
  // A WASM abort (an allocation QuickJS couldn't refuse cleanly, say) lands here, not in the guest.
  const message = err instanceof Error ? err.message : String(err);
  reply = /memory|allocat/i.test(message)
    ? { ok: false, error: codeError('memory_limit', 'The step ran out of memory') }
    : { ok: false, error: codeError('crashed', `The sandbox stopped: ${message}`) };
}
send({ type: 'reply', reply });

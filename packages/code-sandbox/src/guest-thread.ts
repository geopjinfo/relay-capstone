import { parentPort, workerData } from 'node:worker_threads';
import * as releaseSync from '@jitl/quickjs-wasmfile-release-sync';
import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import { codeError, type CodeError, type GuestJob, type GuestReply } from './protocol.js';

// QuickJS needs some native stack of its own; deep recursion fails as a thrown RangeError.
const STACK_BYTES = 512 * 1024;

const port = parentPort;
if (port === null) throw new Error('The code sandbox guest must run in a worker thread');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The host builds the job, but the thread boundary is still a boundary: check it once. */
function parseJob(data: unknown): GuestJob {
  if (!isRecord(data)) throw new Error('code sandbox job is not an object');
  const { source, inputJson, seed, limits } = data;
  if (typeof source !== 'string' || typeof inputJson !== 'string' || !isRecord(limits)) {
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
      !isCount(seed.clock) ||
      !isCount(seed.random) ||
      seed.random > 0xffffffff
    ) {
      throw new Error('code sandbox seed is malformed');
    }
    parsedSeed = { clock: seed.clock, random: seed.random };
  }
  return { source, inputJson, seed: parsedSeed, limits: { memoryBytes, timeMs, outputBytes } };
}

/**
 * Runs before the step's code. `finish` keeps its own copy of JSON.stringify, so the step can't
 * swap it out; the random seed is a checked integer, so it is safe to print into the source.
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
      if (value === undefined) throw new TypeError('The step returned undefined; return a JSON value');
      if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
        throw new TypeError('The step returned a promise; code steps run synchronously');
      }
      const text = stringify(value);
      if (typeof text !== 'string') throw new TypeError('The step returned a value JSON cannot carry');
      return text;
    };
  })()`;
}

function describeError(
  context: QuickJSContext,
  handle: QuickJSHandle,
  stage: 'compile' | 'run',
): CodeError {
  const dumped: unknown = context.dump(handle);
  handle.dispose();
  const name = isRecord(dumped) && typeof dumped.name === 'string' ? dumped.name : 'Error';
  const message =
    isRecord(dumped) && typeof dumped.message === 'string' ? dumped.message : String(dumped);
  const stack = isRecord(dumped) && typeof dumped.stack === 'string' ? dumped.stack : null;
  if (/out of memory/i.test(message))
    return codeError('memory_limit', 'The step ran out of memory');
  if (stage === 'compile' && name === 'SyntaxError') {
    return codeError('syntax', `${name}: ${message}`, stack);
  }
  const reason =
    name === 'TypeError' && /^The step returned/.test(message) ? 'invalid_output' : 'thrown';
  return codeError(reason, `${name}: ${message}`, stack);
}

async function run(job: GuestJob): Promise<GuestReply> {
  if (job.seed !== null) {
    // The WASM build reads the wall clock through this realm's Date.now, and this thread runs
    // nothing else, so pinning it here pins every clock read the guest can make.
    const clock = job.seed.clock;
    Date.now = () => clock;
  }
  // The package's types describe its CJS build, so the variant is typed as the namespace's
  // default; the loader accepts that shape, and at run time the ESM namespace has it too.
  const quickjs = await newQuickJSWASMModuleFromVariant(Promise.resolve(releaseSync));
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

  deadline = performance.now() + job.limits.timeMs;
  const fail = (error: CodeError): GuestReply =>
    timedOut
      ? {
          ok: false,
          error: codeError(
            'time_limit',
            `The step ran past its ${String(job.limits.timeMs)} ms limit`,
          ),
        }
      : { ok: false, error };

  // JSON.parse, not an object literal, so an input key named __proto__ stays a plain key.
  const parse = context.evalCode('JSON.parse', 'relay:input');
  if (parse.error !== undefined) return fail(describeError(context, parse.error, 'run'));
  const input = context.callFunction(
    parse.value,
    context.undefined,
    context.newString(job.inputJson),
  );
  if (input.error !== undefined) return fail(describeError(context, input.error, 'run'));
  const fn = context.evalCode(job.source, 'step.js');
  if (fn.error !== undefined) return fail(describeError(context, fn.error, 'compile'));
  const result = context.callFunction(fn.value, context.undefined, input.value);
  if (result.error !== undefined) return fail(describeError(context, result.error, 'run'));
  const text = context.callFunction(finish.value, context.undefined, result.value);
  if (text.error !== undefined) return fail(describeError(context, text.error, 'run'));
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
port.postMessage(reply);

import type { PlannedStep } from '../planner/plan-next-step.js';
import {
  compileInputSchema,
  INPUT_SCHEMA_MAX_BYTES,
  jsonBytesUpTo,
} from '../schema/json-schema.js';
import type { StepResult } from '../types.js';
import { nextOf, type NodeExecutor } from './executor.js';

/** The most cases one match_input node may list (REQ-623). */
export const MATCH_INPUT_MAX_CASES = 20;
/** A route name: what a later condition compares `{{nodes.<id>.output.route}}` with. */
const ROUTE = /^[a-z][a-z0-9_]{0,63}$/;

interface MatchCase {
  readonly route: string;
  readonly schema: Readonly<Record<string, unknown>>;
}

interface Routing {
  readonly cases: readonly MatchCase[];
  readonly default: string | null;
}

export interface MatchInputProblem {
  readonly code: 'invalid_param_type' | 'invalid_input_schema';
  /** Under the node's params: `routing.cases.1.schema`. */
  readonly path: string;
  readonly message: string;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Checks `routing` the way publish reports it: the shape, unique route names, and each case's
 * schema under the same rules as `usage.input_schema` (REQ-620), so a check is bounded by the
 * schema's size times the value's. Returns the parsed routing when there are no problems.
 */
function readRouting(raw: unknown): { problems: MatchInputProblem[]; routing: Routing | null } {
  const problems: MatchInputProblem[] = [];
  const bad = (path: string, message: string): void => {
    problems.push({ code: 'invalid_param_type', path, message });
  };
  if (!isObject(raw)) {
    bad('routing', 'routing must be an object with cases and an optional default');
    return { problems, routing: null };
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'cases' && key !== 'default') bad(`routing.${key}`, `routing has no "${key}"`);
  }
  const fallback = raw['default'];
  if (fallback !== undefined && (typeof fallback !== 'string' || !ROUTE.test(fallback))) {
    bad('routing.default', 'default must be a route name: lower case, digits and _');
  }
  const cases = raw['cases'];
  if (!Array.isArray(cases) || cases.length === 0 || cases.length > MATCH_INPUT_MAX_CASES) {
    bad('routing.cases', `cases must list 1 to ${String(MATCH_INPUT_MAX_CASES)} cases`);
    return { problems, routing: null };
  }
  const seen = new Set<string>();
  const parsed: MatchCase[] = [];
  cases.forEach((c: unknown, i) => {
    const at = `routing.cases.${String(i)}`;
    if (!isObject(c)) {
      bad(at, 'a case is an object with route and schema');
      return;
    }
    for (const key of Object.keys(c)) {
      if (key !== 'route' && key !== 'schema') bad(`${at}.${key}`, `a case has no "${key}"`);
    }
    const { route, schema } = c;
    if (typeof route !== 'string' || !ROUTE.test(route)) {
      bad(`${at}.route`, 'route must be a name: lower case, digits and _, up to 64 characters');
    } else if (seen.has(route) || route === fallback) {
      bad(`${at}.route`, `route "${route}" is used more than once`);
    } else {
      seen.add(route);
    }
    if (!isObject(schema)) {
      bad(`${at}.schema`, 'schema must be a JSON Schema object');
      return;
    }
    if (jsonBytesUpTo(schema, INPUT_SCHEMA_MAX_BYTES) > INPUT_SCHEMA_MAX_BYTES) {
      bad(`${at}.schema`, `a case schema is at most ${String(INPUT_SCHEMA_MAX_BYTES)} bytes`);
      return;
    }
    const compiled = compileInputSchema(schema);
    if (!compiled.ok) {
      problems.push({
        code: 'invalid_input_schema',
        path: `${at}.schema`,
        message: compiled.reason,
      });
      return;
    }
    if (typeof route === 'string') parsed.push({ route, schema });
  });
  return problems.length > 0
    ? { problems, routing: null }
    : {
        problems,
        routing: { cases: parsed, default: typeof fallback === 'string' ? fallback : null },
      };
}

/** Publish's match_input check (REQ-623), called by the validator for that node type. */
export function checkMatchInputParams(
  params: Readonly<Record<string, unknown>>,
): readonly MatchInputProblem[] {
  return readRouting(params['routing']).problems;
}

type Validate = Extract<ReturnType<typeof compileInputSchema>, { ok: true }>['validate'];

/**
 * Routes a run on the shape of a value, usually `{{trigger.body}}` (REQ-623): the first case
 * whose schema the value matches names the route. Deterministic and side-effect free, so it
 * reruns safely after a crash. A value that isn't a JSON object matches no case.
 */
export function createMatchInputExecutor(): NodeExecutor {
  // Cases come from a frozen snapshot, so the schema text names one validator for good.
  const cache = new Map<string, Validate>();
  const CACHE_ENTRIES = 256;
  const validatorFor = (schema: Readonly<Record<string, unknown>>): Validate | null => {
    const key = JSON.stringify(schema);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const compiled = compileInputSchema(schema, { forRequests: true });
    if (!compiled.ok) return null;
    cache.set(key, compiled.validate);
    if (cache.size > CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
    return compiled.validate;
  };
  const run = (step: PlannedStep): StepResult => {
    const { routing } = readRouting(step.input['routing']);
    if (routing === null) {
      return {
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_routing', message: 'routing no longer passes the publish check' },
      };
    }
    const value = parseValue(step.input['value']);
    if (value !== null) {
      for (const [index, c] of routing.cases.entries()) {
        const validate = validatorFor(c.schema);
        if (validate === null) continue;
        if (validate(value)) {
          return {
            kind: 'succeeded',
            output: { route: c.route, matched: true, case_index: index },
            next: nextOf(step),
          };
        }
      }
    }
    if (routing.default === null) {
      return {
        kind: 'failed',
        class: 'permanent',
        error: {
          code: 'no_route_matched',
          message: 'the value matched no case and routing has no default',
        },
      };
    }
    return {
      kind: 'succeeded',
      output: { route: routing.default, matched: false, case_index: null },
      next: nextOf(step),
    };
  };
  return { type: 'match_input', execute: (step) => Promise.resolve(run(step)) };
}

/** A template renders an object as JSON text (D-055), so the value is parsed back. */
function parseValue(raw: unknown): Readonly<Record<string, unknown>> | null {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

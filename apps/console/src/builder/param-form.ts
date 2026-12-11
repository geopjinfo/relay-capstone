import type { CatalogFieldUi, CatalogNode } from '@relay/contract';
import { HTTP_EXTRA_FIELDS, httpFieldProblem } from './http-request-params.js';

/** How the panel draws a field. The overlay's `schema` widget waits for REQ-321 and draws as JSON. */
export type FieldKind =
  'text' | 'textarea' | 'select' | 'number' | 'duration' | 'currency' | 'json';

export interface FormField {
  readonly key: string;
  readonly label: string;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly help?: string;
  readonly placeholder?: string;
  readonly min?: number;
  readonly max?: number;
  /** A rule beyond type and bounds, as the engine states it; returns why a value is refused. */
  readonly check?: (value: unknown) => string | undefined;
}

export type Parsed =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string };

export const DURATION_UNITS = [
  { unit: 'seconds', seconds: 1 },
  { unit: 'minutes', seconds: 60 },
  { unit: 'hours', seconds: 3_600 },
  { unit: 'days', seconds: 86_400 },
] as const;
export type DurationUnit = (typeof DURATION_UNITS)[number]['unit'];

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

// The response isn't parsed on the way in, so a catalog from a newer or older api is read as
// untrusted shapes: anything unexpected gives no field rather than a crash.
function propertiesOf(node: CatalogNode): Json | undefined {
  const schema: unknown = node.params_schema;
  const props = isObject(schema) ? schema['properties'] : undefined;
  return isObject(props) ? props : undefined;
}

function fieldUi(node: CatalogNode, key: string): CatalogFieldUi | undefined {
  const fields: unknown = node.ui?.fields;
  if (!isObject(fields) || !Object.hasOwn(fields, key)) return undefined;
  return node.ui?.fields[key];
}

// The kind a schema type draws as when the overlay names no widget, or one that doesn't fit.
function kindOf(type: unknown, hasEnum: boolean, widget: string | undefined): FieldKind {
  const byType: FieldKind =
    type === 'number' ? 'number' : type === 'object' ? 'json' : hasEnum ? 'select' : 'text';
  if (widget === undefined) return byType;
  if (type === 'number' && (widget === 'duration' || widget === 'currency')) return widget;
  if (type === 'object' && (widget === 'json' || widget === 'schema')) return 'json';
  if (type === 'string' && widget === 'select') return hasEnum ? 'select' : 'text';
  if (type === 'string' && (widget === 'text' || widget === 'textarea')) {
    return hasEnum ? 'select' : widget;
  }
  return byType;
}

/**
 * The form for a node type (REQ-318): one field per `params_schema` property, in schema order,
 * worded by the overlay. Only `type`, `enum`, `required`, `minimum`, `maximum` and `description`
 * are read; the server stays the validator (ADR-0004), so nothing here compiles the schema.
 */
export function formFields(node: CatalogNode): FormField[] {
  const props = propertiesOf(node);
  if (props === undefined) return [];
  const schema: unknown = node.params_schema;
  const requiredList = isObject(schema) ? schema['required'] : undefined;
  const required = new Set(Array.isArray(requiredList) ? requiredList : []);
  return Object.entries(props).flatMap(([key, raw]): FormField[] => {
    if (!isObject(raw)) return [];
    const ui = fieldUi(node, key);
    const values = Array.isArray(raw['enum'])
      ? raw['enum'].filter((v): v is string => typeof v === 'string')
      : undefined;
    const help = str(ui?.help) ?? str(raw['description']);
    const placeholder = str(ui?.placeholder);
    const labels: unknown = ui?.option_labels;
    const min = num(raw['minimum']);
    const max = num(raw['maximum']);
    return [
      {
        key,
        label: str(ui?.label) ?? key,
        kind: kindOf(raw['type'], values !== undefined, str(ui?.widget)),
        required: required.has(key),
        options: (values ?? []).map((value) => ({
          value,
          label:
            (isObject(labels) && Object.hasOwn(labels, value) ? str(labels[value]) : undefined) ??
            value,
        })),
        ...(help === undefined ? {} : { help }),
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...(node.type === 'http_request' && HTTP_EXTRA_FIELDS.some((k) => k === key)
          ? { check: (value: unknown) => httpFieldProblem(key, value) }
          : {}),
      },
    ];
  });
}

/** Params a step holds that its type doesn't list: publish refuses them, so the panel says so. */
export function unlistedParams(node: CatalogNode, params: Json | undefined): string[] {
  const listed = propertiesOf(node) ?? {};
  return Object.keys(params ?? {}).filter((k) => !Object.hasOwn(listed, k));
}

/** Seconds as the largest unit that holds them whole; an unset wait starts in minutes. */
export function durationParts(seconds: unknown): { amount: string; unit: DurationUnit } {
  const s = num(seconds);
  if (s === undefined) return { amount: '', unit: 'minutes' };
  const fit = [...DURATION_UNITS].reverse().find((u) => s > 0 && s % u.seconds === 0);
  return fit === undefined
    ? { amount: String(s), unit: 'seconds' }
    : { amount: String(s / fit.seconds), unit: fit.unit };
}

function durationWords(seconds: number): string {
  const { amount, unit } = durationParts(seconds);
  return `${amount} ${amount === '1' ? unit.slice(0, -1) : unit}`;
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** What a field's input shows for the value the definition holds. */
export function displayText(field: FormField, value: unknown): string {
  if (value === undefined) return '';
  switch (field.kind) {
    case 'duration':
      return durationParts(value).amount;
    case 'currency': {
      const n = num(value);
      // Whole cents show as 12.50; anything finer shows as stored rather than being rounded away.
      return n !== undefined && Math.abs(n * 100 - Math.round(n * 100)) < 1e-9
        ? n.toFixed(2)
        : asText(value);
    }
    case 'json':
      return JSON.stringify(value, null, 2);
    case 'select':
    case 'number':
    case 'text':
    case 'textarea':
      return asText(value);
  }
}

function bounded(field: FormField, n: number, words: (v: number) => string): Parsed {
  if (field.min !== undefined && n < field.min) {
    return { ok: false, message: `${field.label} must be at least ${words(field.min)}.` };
  }
  if (field.max !== undefined && n > field.max) {
    return { ok: false, message: `${field.label} must be at most ${words(field.max)}.` };
  }
  return { ok: true, value: n };
}

const CURRENCY = /^\$?\s*(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/;

/**
 * What typed text sets the param to: a value, undefined to remove an optional param, or the
 * reason it can't be set. A duration's amount comes with its unit.
 */
export function parseField(field: FormField, text: string, unit?: DurationUnit): Parsed {
  const parsed = parseText(field, text, unit);
  if (!parsed.ok || parsed.value === undefined || field.check === undefined) return parsed;
  const problem = field.check(parsed.value);
  return problem === undefined ? parsed : { ok: false, message: problem };
}

function parseText(field: FormField, text: string, unit?: DurationUnit): Parsed {
  const t = text.trim();
  if (t === '') {
    return field.required
      ? { ok: false, message: `${field.label} is required.` }
      : { ok: true, value: undefined };
  }
  switch (field.kind) {
    case 'select':
      return field.options.some((o) => o.value === text)
        ? { ok: true, value: text }
        : { ok: false, message: `Pick a value for ${field.label}.` };
    case 'number': {
      const n = Number(t);
      return Number.isFinite(n)
        ? bounded(field, n, String)
        : { ok: false, message: `${field.label} must be a number.` };
    }
    case 'currency': {
      if (!CURRENCY.test(t)) {
        return {
          ok: false,
          message: `Enter ${field.label} in dollars and cents, like 12.50.`,
        };
      }
      return bounded(field, Number(t.replace(/[$,\s]/g, '')), (v) => `$${v.toFixed(2)}`);
    }
    case 'duration': {
      const n = Number(t);
      const per = DURATION_UNITS.find((u) => u.unit === (unit ?? 'seconds'))?.seconds ?? 1;
      return Number.isFinite(n)
        ? bounded(field, Math.round(n * per * 1000) / 1000, durationWords)
        : { ok: false, message: `${field.label} must be a number.` };
    }
    case 'json': {
      let value: unknown;
      try {
        value = JSON.parse(t);
      } catch {
        value = undefined;
      }
      return isObject(value)
        ? { ok: true, value }
        : { ok: false, message: `${field.label} must be a JSON object, like {"key": "value"}.` };
    }
    case 'text':
    case 'textarea':
      // Text keeps what was typed, spaces included: a message may well start or end with one.
      return { ok: true, value: text };
  }
}

import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import {
  authorization,
  badName,
  FIRST_PARTY_ORIGINS,
  refused,
  scalarText,
} from './first-party.js';
import { isJsonObject } from '../json-object.js';
import { sendFailureOnce, sentRecord } from './http-call.js';

/** The API version every request pins; a newer one comes with its own tests (D-1538). */
export const NOTION_VERSION = '2026-03-11';

/** A data source id: a UUID, with or without its dashes. */
export const NOTION_ID =
  /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/;

export const NOTION_PROPERTIES_MAX = 100;
export const NOTION_NAME_MAX = 255;
/** Notion's limits: 2,000 characters a text item and 100 items a text property or list. */
const TEXT_ITEM_MAX = 2_000;
const ITEMS_MAX = 100;
/** Notion's limits on an email and a phone number. */
const SHORT_TEXT_MAX = 200;
/** All of a page's properties together, as UTF-8 JSON: Notion refuses a request over 500 KB. */
export const NOTION_PAGE_MAX_BYTES = 450_000;
/** A date or date-time as Notion reads it: ISO 8601, with an optional time and offset. */
export const NOTION_DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** The property types a step can write, each from one plain value. */
export const NOTION_PROPERTY_TYPES = [
  'title',
  'rich_text',
  'number',
  'checkbox',
  'select',
  'status',
  'multi_select',
  'date',
  'url',
  'email',
  'phone_number',
] as const;
type PropertyType = (typeof NOTION_PROPERTY_TYPES)[number];

const isPropertyType = (t: string): t is PropertyType =>
  NOTION_PROPERTY_TYPES.some((known) => known === t);

type Converted = { ok: true; value: unknown } | { ok: false; message: string };

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** Text as Notion's text items, split so no character is cut in half. Empty text clears. */
function richText(text: string, at: string): Converted {
  const items: unknown[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + TEXT_ITEM_MAX, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    items.push({ type: 'text', text: { content: text.slice(i, end) } });
    if (items.length > ITEMS_MAX)
      return {
        ok: false,
        message: `${at} is over ${String(TEXT_ITEM_MAX * ITEMS_MAX)} characters`,
      };
    i = end;
  }
  return { ok: true, value: items };
}

// Notion refuses a comma in an option name, so a name with one fails here, before the send.
const optionName = (name: string, at: string): Converted =>
  name.length > TEXT_ITEM_MAX
    ? { ok: false, message: `${at} is over ${String(TEXT_ITEM_MAX)} characters` }
    : name.includes(',')
      ? { ok: false, message: `${at} holds a comma, which Notion doesn't allow in a name` }
      : { ok: true, value: { name } };

/**
 * One shorthand value as Notion's property value. An empty value clears the property: '' for text,
 * a name, a date, a url, an email, a phone number or a number, and [] for a multi_select.
 */
function convert(type: PropertyType, raw: unknown, at: string): Converted {
  if (type === 'number') {
    if (raw === null || raw === '') return { ok: true, value: { number: null } };
    return typeof raw === 'number' && Number.isFinite(raw)
      ? { ok: true, value: { number: raw } }
      : { ok: false, message: `${at} is not a number` };
  }
  if (type === 'checkbox')
    return typeof raw === 'boolean'
      ? { ok: true, value: { checkbox: raw } }
      : { ok: false, message: `${at} is not true or false` };
  if (type === 'multi_select') {
    if (!Array.isArray(raw)) return { ok: false, message: `${at} is not a list of names` };
    if (raw.length > ITEMS_MAX)
      return { ok: false, message: `${at} has more than ${String(ITEMS_MAX)} names` };
    const names: unknown[] = [];
    for (const item of raw) {
      const name = scalarText(item);
      if (name === null) return { ok: false, message: `${at} holds a value that is not text` };
      if (name === '') return { ok: false, message: `${at} holds a blank name` };
      const option = optionName(name, at);
      if (!option.ok) return option;
      names.push(option.value);
    }
    return { ok: true, value: { multi_select: names } };
  }
  const text = scalarText(raw);
  if (text === null) return { ok: false, message: `${at} is not text` };
  switch (type) {
    case 'title':
    case 'rich_text': {
      const items = richText(text, at);
      return items.ok ? { ok: true, value: { [type]: items.value } } : items;
    }
    case 'select':
    case 'status': {
      if (text === '') return { ok: true, value: { [type]: null } };
      const option = optionName(text, at);
      return option.ok ? { ok: true, value: { [type]: option.value } } : option;
    }
    case 'date':
      if (text !== '' && !NOTION_DATE.test(text))
        return { ok: false, message: `${at} is not an ISO 8601 date, such as 2026-12-09` };
      return { ok: true, value: { date: text === '' ? null : { start: text } } };
    case 'url':
    case 'email':
    case 'phone_number': {
      const max = type === 'url' ? TEXT_ITEM_MAX : SHORT_TEXT_MAX;
      if (text.length > max)
        return { ok: false, message: `${at} is over ${String(max)} characters` };
      return { ok: true, value: { [type]: text === '' ? null : text } };
    }
  }
}

/**
 * The shorthand's shape, which publish also checks: 1 to 100 property names, each holding an
 * object with one known type. A string, or null when the shape holds.
 */
export function propertiesShapeProblem(properties: unknown): string | null {
  if (!isJsonObject(properties)) return 'properties is not an object';
  const names = Object.keys(properties);
  if (names.length === 0) return 'properties is empty';
  if (names.length > NOTION_PROPERTIES_MAX)
    return `properties has more than ${String(NOTION_PROPERTIES_MAX)} names`;
  for (const [name, value] of Object.entries(properties)) {
    const at = `properties.${name.slice(0, 40)}`;
    if (badName(name, NOTION_NAME_MAX)) return `${at} is not a property name`;
    if (!isJsonObject(value) || Object.keys(value).length !== 1)
      return `${at} is not one type and its value, such as {"title": "..."}`;
    const [type] = Object.keys(value);
    if (type === undefined || !isPropertyType(type))
      return `${at} has a type this step can't write; use one of ${NOTION_PROPERTY_TYPES.join(', ')}`;
  }
  return null;
}

/** Notion's properties object from the shorthand, or what's wrong with it. */
export function notionProperties(
  properties: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  const shape = propertiesShapeProblem(properties);
  if (shape !== null || !isJsonObject(properties))
    return { ok: false, message: shape ?? 'properties is not an object' };
  // Entries, not assignment: a property named __proto__ must stay a property.
  const entries: [string, unknown][] = [];
  for (const [name, value] of Object.entries(properties)) {
    if (!isJsonObject(value)) continue;
    for (const [type, raw] of Object.entries(value)) {
      if (!isPropertyType(type)) continue;
      const converted = convert(type, raw, `properties.${name.slice(0, 40)}.${type}`);
      if (!converted.ok) return converted;
      entries.push([name, converted.value]);
    }
  }
  const out: Record<string, unknown> = Object.fromEntries(entries);
  if (new TextEncoder().encode(JSON.stringify(out)).length > NOTION_PAGE_MAX_BYTES)
    return { ok: false, message: `properties is over ${String(NOTION_PAGE_MAX_BYTES)} bytes` };
  return { ok: true, value: out };
}

/**
 * Creates one page in a Notion data source (REQ-473 part two, D-1538), pinned to one API version.
 * A side effect: Notion keeps no idempotency key, so a step reclaimed after dispatch creates the
 * page again.
 */
export function notionCreatePageExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'notion_create_page',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const source = scalarText(step.input['data_source_id'])?.trim() ?? null;
      if (source === null || !NOTION_ID.test(source))
        return refused('invalid_params', 'data_source_id is not a Notion id');
      const properties = notionProperties(step.input['properties']);
      if (!properties.ok) return refused('invalid_params', properties.message);
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url: `${FIRST_PARTY_ORIGINS.notion_create_page}/v1/pages`,
            headers: { authorization: credential, 'notion-version': NOTION_VERSION },
            body: {
              parent: { type: 'data_source_id', data_source_id: source },
              properties: properties.value,
            },
            ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
          },
          ctx.signal,
        );
        const body = response.body;
        const id = isJsonObject(body) ? body['id'] : undefined;
        const url = isJsonObject(body) ? body['url'] : undefined;
        if (typeof id !== 'string' || id === '' || typeof url !== 'string')
          return {
            ...refused('upstream_invalid_response', 'Notion answered without the page id and url'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        return {
          kind: 'succeeded',
          output: { page_id: id, url },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailureOnce(err);
      }
    },
  };
}

import type { PlannedStep } from '../planner/plan-next-step.js';
import { UpstreamError, type SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import {
  authorization,
  badName,
  findLimit,
  FIRST_PARTY_ORIGINS,
  refused,
  scalarText,
} from './first-party.js';
import { isJsonObject } from '../json-object.js';
import { sendFailure, sentRecord } from './http-call.js';
import {
  NOTION_ID,
  NOTION_NAME_MAX,
  NOTION_VERSION,
  notionProperties,
} from './notion-create-page.js';

/** At most this many properties to match on, and pages to return (one page of Notion's list). */
export const NOTION_MATCH_MAX = 10;
export const NOTION_QUERY_MAX = 100;
/** One text item: a longer value can't come back whole from a filter on it. */
const MATCH_TEXT_MAX = 2_000;

/** The property types a query can match on, each against one plain value. */
export const NOTION_MATCH_TYPES = [
  'title',
  'rich_text',
  'number',
  'checkbox',
  'select',
  'status',
  'url',
  'email',
  'phone_number',
] as const;
type MatchType = (typeof NOTION_MATCH_TYPES)[number];
const isMatchType = (t: string): t is MatchType => NOTION_MATCH_TYPES.some((known) => known === t);

interface Condition {
  readonly name: string;
  readonly type: MatchType;
  readonly value: string | number | boolean;
}

type Fail = { ok: false; message: string };
const fail = (message: string): Fail => ({ ok: false, message });

/** Each name with its one type and raw value: the match's shape, which publish also checks. */
function matchEntries(
  match: unknown,
): { ok: true; entries: { name: string; type: MatchType; raw: unknown }[] } | Fail {
  if (!isJsonObject(match)) return fail('match is not an object');
  const pairs = Object.entries(match);
  if (pairs.length === 0) return fail('match is empty');
  if (pairs.length > NOTION_MATCH_MAX)
    return fail(`match has more than ${String(NOTION_MATCH_MAX)} properties`);
  const entries: { name: string; type: MatchType; raw: unknown }[] = [];
  for (const [name, holder] of pairs) {
    const at = `match.${name.slice(0, 40)}`;
    if (badName(name, NOTION_NAME_MAX)) return fail(`${at} is not a property name`);
    const inner = isJsonObject(holder) ? Object.entries(holder) : [];
    const [only] = inner;
    if (only === undefined || inner.length !== 1)
      return fail(`${at} is not one type and its value, such as {"title": "..."}`);
    const [type, raw] = only;
    if (!isMatchType(type))
      return fail(
        `${at} has a type this step can't match; use one of ${NOTION_MATCH_TYPES.join(', ')}`,
      );
    entries.push({ name, type, raw });
  }
  return { ok: true, entries };
}

/** The match's shape problem, or null; values may still be templates at publish. */
export function notionMatchShapeProblem(match: unknown): string | null {
  const shape = matchEntries(match);
  return shape.ok ? null : shape.message;
}

/** The match as conditions, values checked, or what's wrong with it. */
export function notionMatch(match: unknown): { ok: true; conditions: Condition[] } | Fail {
  const shape = matchEntries(match);
  if (!shape.ok) return shape;
  const conditions: Condition[] = [];
  for (const { name, type, raw } of shape.entries) {
    const at = `match.${name.slice(0, 40)}.${type}`;
    if (type === 'number') {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail(`${at} is not a number`);
      conditions.push({ name, type, value: raw });
    } else if (type === 'checkbox') {
      if (typeof raw !== 'boolean') return fail(`${at} is not true or false`);
      conditions.push({ name, type, value: raw });
    } else {
      // Only a literal "" asks for an empty property: a template that rendered nothing must
      // not widen the match to every page where the property is blank.
      if (raw === null || raw === undefined)
        return fail(`${at} is empty; use "" to match an empty property`);
      const text = scalarText(raw);
      if (text === null) return fail(`${at} is not text`);
      if (text.length > MATCH_TEXT_MAX)
        return fail(`${at} is over ${String(MATCH_TEXT_MAX)} characters`);
      conditions.push({ name, type, value: text });
    }
  }
  return { ok: true, conditions };
}

// Empty text matches an empty property, which Notion's equals never does.
function filterOf(c: Condition): Record<string, unknown> {
  const test = c.value === '' ? { is_empty: true } : { equals: c.value };
  return { property: c.name, [c.type]: test };
}

/** Notion's filter: every property equal to its value. */
export function notionFilter(conditions: readonly Condition[]): Record<string, unknown> {
  // An and of one is still a valid filter, and keeps the request one shape.
  return { and: conditions.map(filterOf) };
}

const plainText = (items: unknown): string | null => {
  if (!Array.isArray(items)) return null;
  let text = '';
  for (const item of items) {
    if (!isJsonObject(item) || typeof item['plain_text'] !== 'string') return null;
    text += item['plain_text'];
  }
  return text;
};

const optionNameOf = (option: unknown): string | null =>
  isJsonObject(option) && typeof option['name'] === 'string' ? option['name'] : null;

/** One property value as a plain value, or undefined for a type this step doesn't read. */
function plainValue(property: Readonly<Record<string, unknown>>): unknown {
  const type = property['type'];
  if (typeof type !== 'string') return undefined;
  const raw = property[type];
  switch (type) {
    case 'title':
    case 'rich_text':
      return plainText(raw) ?? undefined;
    case 'number':
      return typeof raw === 'number' ? raw : null;
    case 'checkbox':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'select':
    case 'status':
      return optionNameOf(raw);
    case 'multi_select':
      return Array.isArray(raw) ? raw.map(optionNameOf).filter((n) => n !== null) : undefined;
    case 'date':
      return isJsonObject(raw) && typeof raw['start'] === 'string' ? raw['start'] : null;
    case 'url':
    case 'email':
    case 'phone_number':
    case 'created_time':
    case 'last_edited_time':
      return typeof raw === 'string' ? raw : null;
    default:
      return undefined;
  }
}

// The property must still have the type the match named; a renamed or retyped one never matches.
function propertyEquals(properties: Readonly<Record<string, unknown>>, c: Condition): boolean {
  const property = Object.hasOwn(properties, c.name) ? properties[c.name] : undefined;
  if (!isJsonObject(property) || property['type'] !== c.type) return false;
  const got = plainValue(property);
  if (typeof c.value === 'string') return (got === null ? '' : got) === c.value;
  return got === c.value;
}

function plainProperties(properties: Readonly<Record<string, unknown>>): Record<string, unknown> {
  // Entries, not assignment: a property named __proto__ must stay a property.
  const entries: [string, unknown][] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (!isJsonObject(property)) continue;
    const value = plainValue(property);
    if (value !== undefined) entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * Lists the pages of a data source whose properties equal `match` (REQ-473 part four, D-1660). A
 * read: no step key, retried like any read. Notion narrows a full page with a filter, and every
 * page it returns is checked here for an exact match too, so a looser filter can only make the
 * list shorter; `truncated` says when Notion has more than that page.
 */
export function notionQueryPagesExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'notion_query_pages',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const source = scalarText(step.input['data_source_id'])?.trim() ?? null;
      if (source === null || !NOTION_ID.test(source))
        return refused('invalid_params', 'data_source_id is not a Notion id');
      const match = notionMatch(step.input['match']);
      if (!match.ok) return refused('invalid_params', match.message);
      const limit = findLimit(step.input['limit'], NOTION_QUERY_MAX);
      if (limit === null)
        return refused(
          'invalid_params',
          `limit is not a whole number from 1 to ${String(NOTION_QUERY_MAX)}`,
        );
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url: `${FIRST_PARTY_ORIGINS.notion_query_pages}/v1/data_sources/${source}/query`,
            headers: { authorization: credential, 'notion-version': NOTION_VERSION },
            // Always a full page, so pages the filter lets through can't crowd out exact matches.
            body: { filter: notionFilter(match.conditions), page_size: NOTION_QUERY_MAX },
          },
          ctx.signal,
        );
        const body = response.body;
        const results = isJsonObject(body) ? body['results'] : undefined;
        if (!Array.isArray(results))
          return {
            ...refused('upstream_invalid_response', 'Notion answered without results'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        const truncated = isJsonObject(body) && body['has_more'] === true;
        const pages: unknown[] = [];
        for (const item of results) {
          // A wiki can list data sources too; only pages, and never one in the trash.
          if (!isJsonObject(item) || item['object'] !== 'page' || item['in_trash'] === true)
            continue;
          const properties = item['properties'];
          if (typeof item['id'] !== 'string' || !isJsonObject(properties)) continue;
          if (!match.conditions.every((c) => propertyEquals(properties, c))) continue;
          pages.push({
            id: item['id'],
            url: typeof item['url'] === 'string' ? item['url'] : '',
            created_time: typeof item['created_time'] === 'string' ? item['created_time'] : '',
            properties: plainProperties(properties),
          });
          if (pages.length >= limit) break;
        }
        return {
          kind: 'succeeded',
          output: { pages, count: pages.length, truncated },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

/**
 * Sets properties on one page (REQ-473 part four, D-1660), with the same shorthand as
 * notion_create_page. A side effect with the step key, but setting the same values twice leaves
 * the same page, so a timeout, a 5xx or a 409 edit collision is retried, unlike the create step.
 */
export function notionUpdatePageExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'notion_update_page',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const page = scalarText(step.input['page_id'])?.trim() ?? null;
      if (page === null || !NOTION_ID.test(page))
        return refused('invalid_params', 'page_id is not a Notion id');
      const properties = notionProperties(step.input['properties']);
      if (!properties.ok) return refused('invalid_params', properties.message);
      try {
        const response = await deps.client.send(
          {
            method: 'PATCH',
            url: `${FIRST_PARTY_ORIGINS.notion_update_page}/v1/pages/${page}`,
            headers: { authorization: credential, 'notion-version': NOTION_VERSION },
            body: { properties: properties.value },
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
        const failed = sendFailure(err);
        // Notion's 409 is a write that collided with another edit; it asks for a retry, and
        // setting the same values again is harmless.
        return err instanceof UpstreamError && err.status === 409
          ? { ...failed, class: 'transient' }
          : failed;
      }
    },
  };
}

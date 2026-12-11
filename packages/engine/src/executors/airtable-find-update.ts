import type { PlannedStep } from '../planner/plan-next-step.js';
import type { SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import {
  AIRTABLE_BASE_ID,
  AIRTABLE_NAME_MAX,
  badTableName,
  fieldsProblem,
} from './airtable-create-record.js';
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

/** A record id: "rec" and 14 letters or digits. */
export const AIRTABLE_RECORD_ID = /^rec[A-Za-z0-9]{14}$/;
/** At most this many fields to match on, and records to return (one page of Airtable's list). */
export const AIRTABLE_MATCH_MAX = 10;
export const AIRTABLE_FIND_MAX = 100;
const MATCH_TEXT_MAX = 1_000;

type MatchValue = string | number | boolean;

/**
 * A field name that can sit inside a formula's braces. Airtable has no escape for a brace in a
 * name, and a backslash might act as one, so a name holding either is refused.
 */
export function badMatchName(name: string): boolean {
  return badName(name, AIRTABLE_NAME_MAX) || /[{}\\]/.test(name);
}

// A number the formula can hold as written: String() switches to exponent form past these.
const plainNumber = (n: number): boolean =>
  Number.isFinite(n) && (n === 0 || (Math.abs(n) < 1e21 && Math.abs(n) >= 1e-6));

type Wanted = readonly (readonly [string, MatchValue])[];

/** The match, checked: 1 to 10 field names, each with text, a number or true/false. */
export function airtableMatch(
  match: unknown,
): { ok: true; wanted: Wanted } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!isJsonObject(match)) return fail('match is not an object');
  const entries = Object.entries(match);
  if (entries.length === 0) return fail('match is empty');
  if (entries.length > AIRTABLE_MATCH_MAX)
    return fail(`match has more than ${String(AIRTABLE_MATCH_MAX)} fields`);
  const wanted: (readonly [string, MatchValue])[] = [];
  for (const [name, value] of entries) {
    const at = `match.${name.slice(0, 40)}`;
    if (badMatchName(name)) return fail(`${at} is not a field name a formula can hold`);
    if (typeof value === 'string') {
      if (value.length > MATCH_TEXT_MAX)
        return fail(`${at} is over ${String(MATCH_TEXT_MAX)} characters`);
      // Airtable can't match a carriage return in a formula string at all.
      if (value.includes('\r'))
        return fail(`${at} holds a carriage return, which Airtable can't match`);
    } else if (typeof value === 'number') {
      if (!plainNumber(value)) return fail(`${at} is a number a formula can't hold as written`);
    } else if (typeof value !== 'boolean') return fail(`${at} is not text, a number or true/false`);
    wanted.push([name, value]);
  }
  return { ok: true, wanted };
}

/** The match's problem as text, or null when it holds. */
export function matchProblem(match: unknown): string | null {
  const checked = airtableMatch(match);
  return checked.ok ? null : checked.message;
}

// Airtable documents no escape rules; backslash before backslash and double quote is what its
// formula parser accepts. The exact check after the answer is what decides a match anyway.
const formulaString = (text: string): string =>
  `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

function formulaValue(value: MatchValue): string {
  if (typeof value === 'boolean') return value ? 'TRUE()' : 'FALSE()';
  if (typeof value === 'number') return String(value);
  return formulaString(value);
}

/** The formula that narrows the list: every field equal to its value. */
export function matchFormula(wanted: Wanted): string {
  const terms = wanted.map(([name, value]) => `{${name}}=${formulaValue(value)}`);
  return terms.length === 1 ? terms.join('') : `AND(${terms.join(',')})`;
}

// Airtable leaves empty fields out of a record, so an absent field reads as empty text or false.
function fieldEquals(
  fields: Readonly<Record<string, unknown>>,
  name: string,
  want: MatchValue,
): boolean {
  const got = Object.hasOwn(fields, name) ? fields[name] : undefined;
  // false is an unticked checkbox, which Airtable leaves out; any other value is not false.
  if (typeof want === 'boolean')
    return want ? got === true : got === false || got === undefined || got === null;
  if (typeof want === 'number') return got === want;
  return (got === undefined || got === null ? '' : got) === want;
}

function tableParts(
  step: PlannedStep,
): { ok: true; base: string; table: string } | { ok: false; result: StepResult } {
  const base = scalarText(step.input['base_id'])?.trim() ?? null;
  if (base === null || !AIRTABLE_BASE_ID.test(base))
    return { ok: false, result: refused('invalid_params', 'base_id is not an Airtable base id') };
  const table = scalarText(step.input['table']);
  if (table === null || badTableName(table))
    return {
      ok: false,
      result: refused('invalid_params', 'table is not an Airtable table id or name'),
    };
  return { ok: true, base, table };
}

const tableUrl = (base: string, table: string): string =>
  `${FIRST_PARTY_ORIGINS.airtable_find_records}/v0/${base}/${encodeURIComponent(table)}`;

/**
 * Lists the records whose fields equal `match` (REQ-473 part three, D-1539). A read: no step key,
 * retried like any read. Airtable narrows a full page with a formula, and every record it returns
 * is checked here for an exact match too, so a value that slips the formula's quoting can only
 * make the list shorter, never longer; `truncated` says when more than a page matched.
 */
export function airtableFindRecordsExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'airtable_find_records',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const parts = tableParts(step);
      if (!parts.ok) return parts.result;
      const match = airtableMatch(step.input['match']);
      if (!match.ok) return refused('invalid_params', match.message);
      const wanted = match.wanted;
      const limit = findLimit(step.input['limit'], AIRTABLE_FIND_MAX);
      if (limit === null)
        return refused(
          'invalid_params',
          `limit is not a whole number from 1 to ${String(AIRTABLE_FIND_MAX)}`,
        );
      // Always a full page: records Airtable's looser = lets through must not crowd out exact
      // matches before the check below. `limit` cuts the list after it.
      const query = new URLSearchParams({
        filterByFormula: matchFormula(wanted),
        pageSize: String(AIRTABLE_FIND_MAX),
      });
      try {
        const response = await deps.client.send(
          {
            method: 'GET',
            url: `${tableUrl(parts.base, parts.table)}?${query.toString()}`,
            headers: { authorization: credential },
          },
          ctx.signal,
        );
        const body = response.body;
        const listed = isJsonObject(body) ? body['records'] : undefined;
        if (!Array.isArray(listed))
          return {
            ...refused('upstream_invalid_response', 'Airtable answered without records'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        // More than a page matched the formula: a short list is then not proof of no match.
        const truncated = isJsonObject(body) && typeof body['offset'] === 'string';
        const records: unknown[] = [];
        for (const item of listed) {
          if (
            !isJsonObject(item) ||
            typeof item['id'] !== 'string' ||
            !isJsonObject(item['fields'])
          )
            continue;
          const fields = item['fields'];
          if (!wanted.every(([name, value]) => fieldEquals(fields, name, value))) continue;
          records.push({
            id: item['id'],
            created_time: typeof item['createdTime'] === 'string' ? item['createdTime'] : '',
            fields,
          });
          if (records.length >= limit) break;
        }
        return {
          kind: 'succeeded',
          output: { records, count: records.length, truncated },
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
 * Sets fields on one record (REQ-473 part three, D-1539), typecast off. A side effect with the step
 * key, but setting the same values twice leaves the same record, so a timeout or 5xx is retried
 * like any send, unlike the create steps.
 */
export function airtableUpdateRecordExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'airtable_update_record',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const parts = tableParts(step);
      if (!parts.ok) return parts.result;
      const record = scalarText(step.input['record_id'])?.trim() ?? null;
      if (record === null || !AIRTABLE_RECORD_ID.test(record))
        return refused('invalid_params', 'record_id is not an Airtable record id');
      const fields = step.input['fields'];
      const problem = fieldsProblem(fields);
      if (problem !== null) return refused('invalid_params', problem);
      try {
        const response = await deps.client.send(
          {
            method: 'PATCH',
            url: `${tableUrl(parts.base, parts.table)}/${record}`,
            headers: { authorization: credential },
            body: { fields, typecast: false },
            ...(step.idempotencyKey === null ? {} : { idempotencyKey: step.idempotencyKey }),
          },
          ctx.signal,
        );
        const body = response.body;
        const id = isJsonObject(body) ? body['id'] : undefined;
        if (typeof id !== 'string' || id === '')
          return {
            ...refused('upstream_invalid_response', 'Airtable answered without the record id'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        return {
          kind: 'succeeded',
          output: { record_id: id },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

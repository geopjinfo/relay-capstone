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

/** At most this many fields in one record; a table can hold more, a step shouldn't need them. */
export const AIRTABLE_FIELDS_MAX = 200;

/** All of a record's values together, as JSON; Airtable refuses far smaller requests. */
export const AIRTABLE_RECORD_MAX = 1_000_000;

/** A base id: "app" and 14 letters or digits. Anything else would reshape the request path. */
export const AIRTABLE_BASE_ID = /^app[A-Za-z0-9]{14}$/;

/** Table and field names: Airtable allows almost any text, up to 255 characters. */
export const AIRTABLE_NAME_MAX = 255;

/**
 * A table id or name that can sit in the path: encodeURIComponent leaves "." and "..", which a
 * URL parser would then read as path steps and drop the base id with them.
 */
export function badTableName(name: string): boolean {
  return badName(name, AIRTABLE_NAME_MAX) || name === '.' || name === '..';
}

/**
 * The fields to write, checked: 1 to 200 names, each a name Airtable could hold, and at most
 * 1,000,000 characters of JSON. Values go as given: Airtable checks them against each field's type.
 */
export function fieldsProblem(fields: unknown): string | null {
  if (!isJsonObject(fields)) return 'fields is not an object';
  const names = Object.keys(fields);
  if (names.length === 0) return 'fields is empty';
  if (names.length > AIRTABLE_FIELDS_MAX)
    return `fields has more than ${String(AIRTABLE_FIELDS_MAX)} names`;
  for (const name of names)
    if (badName(name, AIRTABLE_NAME_MAX)) return `fields.${name.slice(0, 40)} is not a field name`;
  if (JSON.stringify(fields).length > AIRTABLE_RECORD_MAX)
    return `fields is over ${String(AIRTABLE_RECORD_MAX)} characters`;
  return null;
}

/**
 * Creates one record with Airtable's create records call (REQ-473, D-1537), typecast off so a
 * value that doesn't fit its field fails instead of creating a select option. A side effect:
 * Airtable keeps no idempotency key, so a step reclaimed after dispatch creates the record again.
 */
export function airtableCreateRecordExecutor(deps: { client: SideEffectClient }): NodeExecutor {
  return {
    type: 'airtable_create_record',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const credential = authorization(step.input['auth']);
      if (credential === null)
        return refused('connection_unusable', 'auth.authorization has no opened credential');
      const base = scalarText(step.input['base_id'])?.trim() ?? null;
      if (base === null || !AIRTABLE_BASE_ID.test(base))
        return refused('invalid_params', 'base_id is not an Airtable base id');
      const table = scalarText(step.input['table']);
      if (table === null || badTableName(table))
        return refused('invalid_params', 'table is not an Airtable table id or name');
      const fields = step.input['fields'];
      const problem = fieldsProblem(fields);
      if (problem !== null) return refused('invalid_params', problem);
      try {
        const response = await deps.client.send(
          {
            method: 'POST',
            url: `${FIRST_PARTY_ORIGINS.airtable_create_record}/v0/${base}/${encodeURIComponent(table)}`,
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
        const created = isJsonObject(body) ? body['createdTime'] : undefined;
        if (typeof created !== 'string')
          return {
            ...refused('upstream_invalid_response', 'Airtable answered without createdTime'),
            attempts: [sentRecord(response, 'upstream_invalid_response')],
          };
        return {
          kind: 'succeeded',
          output: {
            record_id: id,
            created_time: created,
          },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailureOnce(err);
      }
    },
  };
}

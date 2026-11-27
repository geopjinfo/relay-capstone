import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  parseDefinition,
  RUN_STATUSES as ENGINE_RUN_STATUSES,
  STEP_STATUSES as ENGINE_STEP_STATUSES,
  type PublishErrorCode as EnginePublishErrorCode,
  type WorkflowDefinition as EngineDefinition,
} from '@relay/engine';
import {
  API_ERROR_CODES,
  ErrorBody,
  PUBLISH_ERROR_CODES,
  RUN_STATUSES,
  RunListQuery,
  STEP_STATUSES,
  Timestamp,
  TriggerRequest,
  WorkflowDefinition,
  type PublishErrorCode,
  type WorkflowDefinition as ContractDefinition,
} from '@relay/contract';

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Compile-time drift checks: a change on either side fails `tsc -b`.
const definitionsMatch: Same<Mutable<EngineDefinition>, Mutable<ContractDefinition>> = true;
const publishCodesMatch: Same<EnginePublishErrorCode, PublishErrorCode> = true;

const seeds = z
  .object({ workflows: z.array(z.unknown()) })
  .parse(
    JSON.parse(
      readFileSync(new URL('../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
    ),
  ).workflows;

const minimal = {
  id: 'wf_x',
  name: 'x',
  trigger: { type: 'manual' },
  entry: 'a',
  limits: { max_steps: 5 },
  nodes: [{ id: 'a', type: 'notify', params: { channel: 'chat' }, next: null }],
};

describe('D-090: contract schemas', () => {
  it('D-090: matches the engine definition type and publish codes', () => {
    expect(definitionsMatch).toBe(true);
    expect(publishCodesMatch).toBe(true);
    expect(new Set(PUBLISH_ERROR_CODES).size).toBe(PUBLISH_ERROR_CODES.length);
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
  });

  it('D-090: keeps the status sets equal to the engine state machine', () => {
    expect([...RUN_STATUSES]).toEqual([...ENGINE_RUN_STATUSES]);
    expect([...STEP_STATUSES]).toEqual([...ENGINE_STEP_STATUSES]);
  });

  it('D-090: parses every seed losslessly, the same way the engine does', () => {
    expect(seeds).toHaveLength(4);
    for (const seed of seeds) {
      const ours = WorkflowDefinition.safeParse(seed);
      expect(ours.success).toBe(true);
      expect(ours.data).toEqual(seed);
      expect(parseDefinition(seed).ok).toBe(true);
    }
  });

  it.each([
    ['an unknown top-level key', { ...minimal, owner: 'x' }],
    ['an unknown trigger key', { ...minimal, trigger: { type: 'manual', extra: 1 } }],
    ['an unknown limits key', { ...minimal, limits: { max_steps: 5, x: 1 } }],
    ['an unknown node key', { ...minimal, nodes: [{ id: 'a', type: 'notify', when: 1 }] }],
    ['a zero step cap', { ...minimal, limits: { max_steps: 0 } }],
  ])('D-090: rejects %s like the engine parser', (_label, body) => {
    expect(WorkflowDefinition.safeParse(body).success).toBe(false);
    expect(parseDefinition(body).ok).toBe(false);
  });

  it('D-090: leaves unknown node types and dangling refs to publish validation', () => {
    const body = { ...minimal, entry: 'ghost', nodes: [{ id: 'a', type: 'teleport' }] };
    expect(WorkflowDefinition.safeParse(body).success).toBe(true);
    expect(parseDefinition(body).ok).toBe(true);
  });

  it('D-090: times are RFC 3339 UTC with a Z, nothing else', () => {
    expect(Timestamp.safeParse('2026-11-26T10:15:00.123Z').success).toBe(true);
    expect(Timestamp.safeParse('2026-11-26T10:15:00Z').success).toBe(true);
    expect(Timestamp.safeParse('2026-11-26T10:15:00+01:00').success).toBe(false);
    expect(Timestamp.safeParse('2026-11-26 10:15:00').success).toBe(false);
  });

  it('D-090: the error body takes only catalogued codes and its own keys', () => {
    expect(ErrorBody.safeParse({ error: { code: 'not_found', message: 'x' } }).success).toBe(true);
    expect(ErrorBody.safeParse({ error: { code: 'teapot', message: 'x' } }).success).toBe(false);
    expect(
      ErrorBody.safeParse({ error: { code: 'not_found', message: 'x', stack: 'at' } }).success,
    ).toBe(false);
  });

  it('D-090: the trigger envelope is strict and its input is any object', () => {
    expect(TriggerRequest.safeParse({ input: { a: { b: 1 } } }).success).toBe(true);
    expect(TriggerRequest.safeParse({ input: {}, extra: 1 }).success).toBe(false);
    expect(TriggerRequest.safeParse({ input: [] }).success).toBe(false);
  });

  it('D-090: the runs query caps the page size at 200 and defaults to 50', () => {
    expect(RunListQuery.parse({}).limit).toBe(50);
    expect(RunListQuery.parse({ limit: '200' }).limit).toBe(200);
    expect(RunListQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(RunListQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(RunListQuery.safeParse({ offset: '1' }).success).toBe(false);
  });
});

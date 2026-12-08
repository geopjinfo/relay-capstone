import type { ResolvedFlag } from '@relay/contract';
import type { LackingWorker } from '@relay/db';
import { PRESENCE_FRESH_SECONDS } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { describeRefusals, featureRefusals } from '../../../src/services/feature-guard-service.js';

const flag = (value: boolean): ResolvedFlag[] => [
  {
    name: 'RELAY_SECRETS',
    value,
    source: value ? 'env' : 'default',
    graded: 'forced_off',
    description: 'secrets store',
  },
];
const secretsOn = flag(true);
const secretsOff = flag(false);

function presence(workers: LackingWorker[]) {
  const asked: [string, number][] = [];
  return {
    asked,
    lacking: (feature: string, fresh: number) => {
      asked.push([feature, fresh]);
      return Promise.resolve(workers);
    },
  };
}

describe('feature guard (REQ-223b)', () => {
  it('REQ-223b: turning RELAY_SECRETS on while a live worker lacks secret_refs is refused, naming it', async () => {
    const p = presence([
      { owner: 'worker-a', workerVersion: 'claim-features/1' },
      { owner: 'worker-b', workerVersion: null },
    ]);
    const refusals = await featureRefusals(secretsOn, p);
    expect(p.asked).toEqual([['secret_refs', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ feature: 'secret_refs', flag: 'RELAY_SECRETS' });
    const text = describeRefusals(refusals);
    expect(text).toContain('RELAY_SECRETS');
    expect(text).toContain('worker-a (claim-features/1)');
    expect(text).toContain('worker-b (no fresh presence row: older worker or not announcing)');
  });

  it('REQ-223b: with every live worker declaring it, the flag may turn on', async () => {
    expect(await featureRefusals(secretsOn, presence([]))).toEqual([]);
  });

  it('REQ-223b: with the flag off nothing is asked, so graded and step one start as before', async () => {
    const p = presence([{ owner: 'worker-a', workerVersion: null }]);
    expect(await featureRefusals(secretsOff, p)).toEqual([]);
    expect(p.asked).toEqual([]);
  });
});

describe('feature guard for limits (REQ-234)', () => {
  const limitsOn: ResolvedFlag[] = [
    {
      name: 'RELAY_ENFORCE_LIMITS',
      value: true,
      source: 'env',
      graded: 'forced_off',
      description: 'limits',
    },
  ];

  it('REQ-234: RELAY_ENFORCE_LIMITS on while a live worker lacks enforced_limits is refused', async () => {
    const p = presence([{ owner: 'worker-a', workerVersion: 'claim-features/1' }]);
    const refusals = await featureRefusals(limitsOn, p);
    expect(p.asked).toEqual([['enforced_limits', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'enforced_limits', flag: 'RELAY_ENFORCE_LIMITS' }]);
    expect(describeRefusals(refusals)).toContain('RELAY_ENFORCE_LIMITS');
  });

  it('REQ-494: RELAY_OPENAPI_IMPORT on while a live worker lacks call_operation_step is refused', async () => {
    const p = presence([{ owner: 'worker-a', workerVersion: 'claim-features/2' }]);
    const importOn: ResolvedFlag[] = [
      {
        name: 'RELAY_OPENAPI_IMPORT',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'openapi import',
      },
    ];
    const refusals = await featureRefusals(importOn, p);
    expect(p.asked).toEqual([['call_operation_step', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([
      { feature: 'call_operation_step', flag: 'RELAY_OPENAPI_IMPORT' },
    ]);
  });

  it('REQ-285: RELAY_SUBWORKFLOWS on while a live worker lacks call_workflow_step is refused', async () => {
    const p = presence([{ owner: 'worker-a', workerVersion: 'claim-features/2' }]);
    const on: ResolvedFlag[] = [
      {
        name: 'RELAY_SUBWORKFLOWS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'sub-workflows',
      },
    ];
    const refusals = await featureRefusals(on, p);
    expect(p.asked).toEqual([['call_workflow_step', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'call_workflow_step', flag: 'RELAY_SUBWORKFLOWS' }]);
  });

  it('REQ-234: the secrets flag alone never asks about enforced_limits', async () => {
    const p = presence([]);
    await featureRefusals(secretsOn, p);
    expect(p.asked.map(([f]) => f)).toEqual(['secret_refs']);
  });

  it('REQ-265: RELAY_PRIORITY on while a live worker lacks priority_credit is refused', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/1' }]);
    const priorityOn: ResolvedFlag[] = [
      {
        name: 'RELAY_PRIORITY',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'priority',
      },
    ];
    const refusals = await featureRefusals(priorityOn, p);
    expect(p.asked).toEqual([['priority_credit', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'priority_credit', flag: 'RELAY_PRIORITY' }]);
    expect(describeRefusals(refusals)).toContain('worker-old (claim-features/1)');
  });

  it('REQ-264: RELAY_CONCURRENCY_KEYS on while a live worker lacks concurrency_keys is refused', async () => {
    const p = presence([{ owner: 'worker-unkeyed', workerVersion: 'claim-features/2' }]);
    const keysOn: ResolvedFlag[] = [
      {
        name: 'RELAY_CONCURRENCY_KEYS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'concurrency keys',
      },
    ];
    const refusals = await featureRefusals(keysOn, p);
    expect(p.asked).toEqual([['concurrency_keys', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([
      { feature: 'concurrency_keys', flag: 'RELAY_CONCURRENCY_KEYS' },
    ]);
    expect(describeRefusals(refusals)).toContain('RELAY_CONCURRENCY_KEYS needs every live worker');
  });

  it('REQ-238: RELAY_FAILURE_ROUTING on checks for workers lacking failure_routing', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const routingOn: ResolvedFlag[] = [
      {
        name: 'RELAY_FAILURE_ROUTING',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'failure routing',
      },
    ];
    const refusals = await featureRefusals(routingOn, p);
    expect(p.asked).toEqual([['failure_routing', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'failure_routing', flag: 'RELAY_FAILURE_ROUTING' }]);
  });

  it('REQ-497, REQ-284, REQ-623, REQ-626, REQ-463: RELAY_EXT_CATALOG on checks for workers lacking any extension step feature', async () => {
    const p = presence([{ owner: 'worker-plain', workerVersion: 'claim-features/2' }]);
    const extOn: ResolvedFlag[] = [
      {
        name: 'RELAY_EXT_CATALOG',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'extension catalog',
      },
    ];
    const refusals = await featureRefusals(extOn, p);
    expect(p.asked).toEqual([
      ['code_step', PRESENCE_FRESH_SECONDS],
      ['match_input_step', PRESENCE_FRESH_SECONDS],
      ['wait_event_step', PRESENCE_FRESH_SECONDS],
      ['send_email_step', PRESENCE_FRESH_SECONDS],
      ['send_email_rich', PRESENCE_FRESH_SECONDS],
      ['slack_message_step', PRESENCE_FRESH_SECONDS],
      ['sheets_append_row_step', PRESENCE_FRESH_SECONDS],
      ['airtable_record_step', PRESENCE_FRESH_SECONDS],
      ['notion_page_step', PRESENCE_FRESH_SECONDS],
      ['airtable_find_update_steps', PRESENCE_FRESH_SECONDS],
      ['notion_query_update_steps', PRESENCE_FRESH_SECONDS],
      ['sheets_find_update_steps', PRESENCE_FRESH_SECONDS],
    ]);
    expect(refusals).toMatchObject([
      { feature: 'code_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'match_input_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'wait_event_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'send_email_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'send_email_rich', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'slack_message_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'sheets_append_row_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'airtable_record_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'notion_page_step', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'airtable_find_update_steps', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'notion_query_update_steps', flag: 'RELAY_EXT_CATALOG' },
      { feature: 'sheets_find_update_steps', flag: 'RELAY_EXT_CATALOG' },
    ]);
  });

  it('REQ-460, REQ-466: RELAY_CONNECTIONS on while a live worker lacks connection_refs is refused', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const connectionsOn: ResolvedFlag[] = [
      {
        name: 'RELAY_CONNECTIONS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'connections',
      },
    ];
    const refusals = await featureRefusals(connectionsOn, p);
    expect(p.asked).toEqual([
      ['connection_refs', PRESENCE_FRESH_SECONDS],
      ['http_request_params', PRESENCE_FRESH_SECONDS],
      ['oauth2_connections', PRESENCE_FRESH_SECONDS],
      ['oauth2_consent', PRESENCE_FRESH_SECONDS],
    ]);
    expect(refusals).toMatchObject([
      { feature: 'connection_refs', flag: 'RELAY_CONNECTIONS' },
      // REQ-465: a worker that would drop http_request's query, response or caps is refused too.
      { feature: 'http_request_params', flag: 'RELAY_CONNECTIONS' },
      // REQ-466: and one that can't get OAuth2 tokens would fail those steps for good.
      { feature: 'oauth2_connections', flag: 'RELAY_CONNECTIONS' },
      // REQ-466 part two: a part-one worker can't use a consent grant.
      { feature: 'oauth2_consent', flag: 'RELAY_CONNECTIONS' },
    ]);
  });

  it('REQ-499: RELAY_AI_INPUT_GUARD on checks for workers lacking ai_input_guard', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const guardOn: ResolvedFlag[] = [
      {
        name: 'RELAY_AI_INPUT_GUARD',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'input guard',
      },
    ];
    const refusals = await featureRefusals(guardOn, p);
    expect(p.asked).toEqual([
      ['ai_input_guard', PRESENCE_FRESH_SECONDS],
      ['ai_input_guard_approval', PRESENCE_FRESH_SECONDS],
    ]);
    expect(refusals).toMatchObject([
      { feature: 'ai_input_guard', flag: 'RELAY_AI_INPUT_GUARD' },
      { feature: 'ai_input_guard_approval', flag: 'RELAY_AI_INPUT_GUARD' },
    ]);
  });

  it('REQ-584: RELAY_RETRY_POLICIES on while a live worker lacks retry_policies is refused', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const on: ResolvedFlag[] = [
      {
        name: 'RELAY_RETRY_POLICIES',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'retry policies',
      },
    ];
    const refusals = await featureRefusals(on, p);
    expect(p.asked).toEqual([['retry_policies', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'retry_policies', flag: 'RELAY_RETRY_POLICIES' }]);
  });

  it('REQ-470: RELAY_MCP_CLIENT on while a live worker lacks mcp_tools is refused', async () => {
    const p = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const on: ResolvedFlag[] = [
      {
        name: 'RELAY_MCP_CLIENT',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'mcp client',
      },
    ];
    const refusals = await featureRefusals(on, p);
    expect(p.asked).toEqual([['mcp_tools', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'mcp_tools', flag: 'RELAY_MCP_CLIENT' }]);
  });
});

describe('feature guard for routed ai steps (REQ-416)', () => {
  it('REQ-416: RELAY_PROVIDER_CONNECTIONS on while a live worker lacks ai_routes is refused, naming it', async () => {
    const on: ResolvedFlag[] = [
      {
        name: 'RELAY_PROVIDER_CONNECTIONS',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'provider connections',
      },
    ];
    const p = presence([{ owner: 'worker-direct', workerVersion: 'claim-features/1' }]);
    const refusals = await featureRefusals(on, p);
    expect(p.asked).toEqual([['ai_routes', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'ai_routes', flag: 'RELAY_PROVIDER_CONNECTIONS' }]);
    expect(describeRefusals(refusals)).toContain('worker-direct');
  });
});

describe('feature guard for the exact-match cache (REQ-422)', () => {
  it('REQ-422: RELAY_AI_CACHE on while a live worker lacks ai_cache is refused, naming it', async () => {
    const on: ResolvedFlag[] = [
      {
        name: 'RELAY_AI_CACHE',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'ai cache',
      },
    ];
    const p = presence([{ owner: 'worker-direct', workerVersion: 'claim-features/1' }]);
    const refusals = await featureRefusals(on, p);
    expect(p.asked).toEqual([['ai_cache', PRESENCE_FRESH_SECONDS]]);
    expect(refusals).toMatchObject([{ feature: 'ai_cache', flag: 'RELAY_AI_CACHE' }]);
    expect(describeRefusals(refusals)).toContain('worker-direct');
  });
});

describe('retrieve_step guard (REQ-475)', () => {
  const flag = (name: 'RELAY_KNOWLEDGE_BASE' | 'RELAY_EXT_CATALOG'): ResolvedFlag => ({
    name,
    value: true,
    source: 'env',
    graded: 'forced_off',
    description: name,
  });

  it('REQ-475: knowledge bases alone (uploads only) ask nothing of the workers; with the extension catalog they need retrieve_step', async () => {
    const alone = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    expect(await featureRefusals([flag('RELAY_KNOWLEDGE_BASE')], alone)).toEqual([]);
    expect(alone.asked).toEqual([]);
    const both = presence([{ owner: 'worker-old', workerVersion: 'claim-features/2' }]);
    const refusals = await featureRefusals(
      [flag('RELAY_KNOWLEDGE_BASE'), flag('RELAY_EXT_CATALOG')],
      both,
    );
    expect(refusals).toContainEqual(
      expect.objectContaining({ feature: 'retrieve_step', flag: 'RELAY_KNOWLEDGE_BASE' }),
    );
  });
});

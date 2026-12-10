import { describe, expect, it } from 'vitest';
import { declaredFeatures, planAiSpendFor, runnableExtensionTypes } from '../../src/compose.js';

describe('declared engine features', () => {
  it('REQ-494: call_operation_step is declared only by a worker that can read imported operations', () => {
    const listed = ['code', 'send_email', 'call_operation'];
    const features = (operations: boolean) =>
      declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(listed, { operations }),
      });
    expect(features(true)).toContain('call_operation_step');
    expect(features(false)).not.toContain('call_operation_step');
    expect(features(false)).toContain('send_email_step');
  });

  it('REQ-475: retrieve_step is declared only by a worker that can embed a query and read the bases', () => {
    const listed = ['code', 'call_operation', 'retrieve'];
    const features = (knowledge: boolean | undefined) =>
      declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(listed, {
          operations: false,
          ...(knowledge === undefined ? {} : { knowledge }),
        }),
      });
    expect(features(true)).toContain('retrieve_step');
    expect(features(false)).not.toContain('retrieve_step');
    expect(features(undefined)).not.toContain('retrieve_step');
    expect(features(true)).not.toContain('call_operation_step');
  });

  it('REQ-581: production workers declare recovery independently of API admission', () => {
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, recoveryStepCeiling: 1_000 }),
    ).toContain('failed_run_recovery');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'failed_run_recovery',
    );
  });

  it('REQ-581: a production worker advertises only its configured recovery ceiling', () => {
    const features = declaredFeatures({
      secrets: false,
      enforceLimits: false,
      recoveryStepCeiling: 51,
    });
    expect(features).toContain('failed_run_recovery_ceiling:51');
    expect(features).not.toContain('failed_run_recovery_ceiling:1000');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'failed_run_recovery_ceiling:51',
    );
  });

  it('REQ-234: a worker declares enforced_limits only with RELAY_ENFORCE_LIMITS on', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'enforced_limits',
    );
    expect(declaredFeatures({ secrets: false, enforceLimits: true })).toContain('enforced_limits');
  });

  it('REQ-584: a worker declares retry_policies only with RELAY_RETRY_POLICIES on', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'retry_policies',
    );
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, retryPolicies: true }),
    ).toContain('retry_policies');
  });

  it('REQ-264: a worker declares concurrency_keys only with RELAY_CONCURRENCY_KEYS on', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'concurrency_keys',
    );
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, concurrencyKeys: true }),
    ).toContain('concurrency_keys');
  });

  it('REQ-266: a worker declares throttle_keys only with both key flags on', () => {
    const base = { secrets: false, enforceLimits: false };
    expect(declaredFeatures({ ...base, throttleKeys: true })).not.toContain('throttle_keys');
    expect(declaredFeatures({ ...base, concurrencyKeys: true })).not.toContain('throttle_keys');
    expect(declaredFeatures({ ...base, concurrencyKeys: true, throttleKeys: true })).toContain(
      'throttle_keys',
    );
  });

  it('REQ-223b: secret_refs is declared only with the secret resolver built', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).toContain('secret_refs');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain('secret_refs');
  });

  it('REQ-470: mcp_tools is declared only with the MCP caller and the connection resolver built', () => {
    const base = { secrets: true, enforceLimits: false };
    expect(declaredFeatures({ ...base, connections: true, mcp: true })).toContain('mcp_tools');
    expect(declaredFeatures({ ...base, connections: true })).not.toContain('mcp_tools');
    expect(declaredFeatures({ ...base, mcp: true })).not.toContain('mcp_tools');
  });

  it('REQ-460: connection_refs is declared only with the connection resolver built', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false, connections: true })).toContain(
      'connection_refs',
    );
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).not.toContain(
      'connection_refs',
    );
  });

  it('REQ-466: oauth2_connections and oauth2_consent are declared with the connection resolver, which gets the tokens', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false, connections: true })).toEqual(
      expect.arrayContaining(['oauth2_connections', 'oauth2_consent']),
    );
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).not.toContain(
      'oauth2_connections',
    );
  });

  it('REQ-416: ai_routes is declared only by a worker that calls the gateway and can open run keys', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false, aiRoutes: true })).toContain(
      'ai_routes',
    );
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).not.toContain('ai_routes');
  });

  it('REQ-422: ai_cache is declared only by a worker that calls the gateway', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false, aiCache: true })).toContain(
      'ai_cache',
    );
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain('ai_cache');
  });

  it('REQ-499: every worker declares ai_input_guard, since every ai executor applies the guard', () => {
    for (const secrets of [false, true]) {
      expect(declaredFeatures({ secrets, enforceLimits: false })).toContain('ai_input_guard');
    }
  });

  it('REQ-265: every worker declares priority_credit, since its claim honours the credit', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toEqual([
      'priority_credit',
      'failure_routing',
      'ai_input_guard',
      'ai_input_guard_approval',
      'http_request_params',
    ]);
    expect(declaredFeatures({ secrets: true, enforceLimits: true })).toEqual([
      'secret_refs',
      'secret_bindings',
      'enforced_limits',
      'priority_credit',
      'failure_routing',
      'ai_input_guard',
      'ai_input_guard_approval',
      'http_request_params',
    ]);
  });

  it('REQ-384: a worker with the secrets store declares secret_bindings, since it sends a tenant’s bound secret', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).toContain('secret_bindings');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'secret_bindings',
    );
  });

  it('REQ-465: every worker declares http_request_params, since it reads query, response and caps', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toContain(
      'http_request_params',
    );
  });

  it('REQ-238: every worker declares failure_routing', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toContain('failure_routing');
  });

  it('REQ-497: a worker declares code_step only when its extension catalog lists code', () => {
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, extensionNodeTypes: ['code'] }),
    ).toContain('code_step');
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, extensionNodeTypes: [] }),
    ).not.toContain('code_step');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain('code_step');
  });

  it('REQ-284, REQ-623, REQ-626: a worker declares the step feature of each extension node its catalog lists', () => {
    const all = declaredFeatures({
      secrets: false,
      enforceLimits: false,
      extensionNodeTypes: ['code', 'match_input', 'wait_event', 'send_email'],
    });
    expect(all).toEqual(
      expect.arrayContaining([
        'code_step',
        'match_input_step',
        'wait_event_step',
        'send_email_step',
      ]),
    );
    const codeOnly = declaredFeatures({
      secrets: false,
      enforceLimits: false,
      extensionNodeTypes: ['code'],
    });
    expect(codeOnly).not.toContain('wait_event_step');
    expect(codeOnly).not.toContain('match_input_step');
    expect(codeOnly).not.toContain('send_email_step');
  });

  it('REQ-463: a worker that runs send_email also declares send_email_rich; one without it does not', () => {
    expect(
      declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: ['send_email'],
      }),
    ).toEqual(expect.arrayContaining(['send_email_step', 'send_email_rich']));
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, extensionNodeTypes: ['code'] }),
    ).not.toContain('send_email_rich');
  });
});

describe('plan AI spend limit (REQ-752)', () => {
  const ai = (provider: 'mock' | 'direct' | 'prism' | 'recorded') =>
    ({ provider, model: 'gpt-6-luna', maxTokens: 1_000, timeoutMs: 30_000 }) as const;

  it('REQ-752: only a multi-mode worker with a real model key holds steps to the plan', () => {
    expect(planAiSpendFor({ tenancy: 'multi', ai: ai('direct') })).toEqual({
      model: 'gpt-6-luna',
      maxTokens: 1_000,
      timeoutMs: 30_000,
    });
    expect(planAiSpendFor({ tenancy: 'multi', ai: ai('prism') })).not.toBeNull();
    expect(planAiSpendFor({ tenancy: 'multi', ai: ai('mock') })).toBeNull();
    expect(planAiSpendFor({ tenancy: 'multi', ai: ai('recorded') })).toBeNull();
  });

  it('REQ-752: single mode builds no plan check, whatever its provider', () => {
    for (const p of ['mock', 'direct', 'prism', 'recorded'] as const) {
      expect(planAiSpendFor({ tenancy: 'single', ai: ai(p) })).toBeNull();
    }
  });
});

import { MAX_DELAY_SECONDS } from '../../../src/executors/delay.js';
import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import {
  validateDefinition,
  type ValidateOptions,
} from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function definition(overrides: Record<string, unknown>): WorkflowDefinition {
  const result = parseDefinition({
    id: 'wf_test',
    name: 'Test',
    trigger: { type: 'manual' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'n1',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

function errorCodes(def: WorkflowDefinition): string[] {
  const result = validateDefinition(def, catalog);
  return result.ok ? [] : result.errors.map((e) => e.code);
}

const notify = { channel: 'chat', to: '#x', message: 'hi' };

describe('validateDefinition', () => {
  it('REQ-003: accepts every seed with no errors and no warnings', () => {
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      const res = validateDefinition(seed, catalog);
      expect(res.ok, seed.id).toBe(true);
      // Every seed sets the two unenforced limits; that notice is the only warning (REQ-202).
      expect(
        res.warnings.filter((w) => w.code !== 'limit_not_enforced'),
        seed.id,
      ).toEqual([]);
    }
  });

  it('REQ-202: publish warns that timeout_seconds and max_ai_tokens are not enforced', () => {
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(validateDefinition(seed, catalog).warnings, seed.id).toEqual([
        expect.objectContaining({ code: 'limit_not_enforced', path: 'limits.timeout_seconds' }),
        expect.objectContaining({ code: 'limit_not_enforced', path: 'limits.max_ai_tokens' }),
      ]);
    }
    const bare = definition({ limits: { max_steps: 5 } });
    expect(validateDefinition(bare, catalog).warnings).toEqual([]);
    // Each limit warns on its own path only.
    const onlyTimeout = definition({ limits: { max_steps: 5, timeout_seconds: 60 } });
    expect(validateDefinition(onlyTimeout, catalog).warnings.map((w) => w.path)).toEqual([
      'limits.timeout_seconds',
    ]);
    const onlyTokens = definition({ limits: { max_steps: 5, max_ai_tokens: 100 } });
    expect(validateDefinition(onlyTokens, catalog).warnings.map((w) => w.path)).toEqual([
      'limits.max_ai_tokens',
    ]);
  });

  it('REQ-202, D-272: max_ai_tokens 0 with an AI node warns at that node; 0 without one does not', () => {
    const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));
    const triage = seeds.find((s) => s.id === 'wf_support_triage');
    if (triage === undefined) throw new Error('wf_support_triage missing');
    const zero = { ...triage, limits: { ...triage.limits, max_ai_tokens: 0 } };
    const aiIndex = zero.nodes.findIndex((n) => n.type === 'ai');
    const res = validateDefinition(zero, catalog);
    expect(res.ok).toBe(true);
    expect(res.warnings).toContainEqual(
      expect.objectContaining({ code: 'ai_token_budget_zero', path: `nodes.${String(aiIndex)}` }),
    );
    // The three seeds with max_ai_tokens 0 have no AI node, so they get no such warning.
    for (const seed of seeds.filter((s) => s.limits.max_ai_tokens === 0)) {
      expect(validateDefinition(seed, catalog).warnings.map((w) => w.code)).not.toContain(
        'ai_token_budget_zero',
      );
    }
  });

  it('REQ-234: an enforced limit gets no limit_not_enforced, and a 0 budget says the AI step fails', () => {
    const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));
    for (const seed of seeds) {
      expect(
        validateDefinition(seed, catalog, { enforcedLimits: ['max_ai_tokens'] }).warnings,
        seed.id,
      ).toEqual([
        expect.objectContaining({ code: 'limit_not_enforced', path: 'limits.timeout_seconds' }),
      ]);
      expect(
        validateDefinition(seed, catalog, { enforcedLimits: ['timeout_seconds', 'max_ai_tokens'] })
          .warnings,
        seed.id,
      ).toEqual([]);
    }
    const triage = seeds.find((s) => s.id === 'wf_support_triage');
    if (triage === undefined) throw new Error('wf_support_triage missing');
    const zero = { ...triage, limits: { ...triage.limits, max_ai_tokens: 0 } };
    const res = validateDefinition(zero, catalog, { enforcedLimits: ['max_ai_tokens'] });
    expect(res.warnings.find((w) => w.code === 'ai_token_budget_zero')?.message).toMatch(
      /fails before calling the model$/,
    );
  });

  it('REQ-003: accepts a backward jump, so wf_runaway publishes', () => {
    const runaway = loadSeedWorkflows(readPackJson('seed_workflows.json')).find(
      (s) => s.id === 'wf_runaway',
    );
    expect(runaway).toBeDefined();
    if (runaway) expect(validateDefinition(runaway, catalog).ok).toBe(true);
    const loop = definition({
      nodes: [
        { id: 'n1', type: 'delay', params: { seconds: 1 }, next: 'n2' },
        { id: 'n2', type: 'delay', params: { seconds: 1 }, next: 'n1' },
      ],
    });
    expect(validateDefinition(loop, catalog).ok).toBe(true);
  });

  it('REQ-003: gives the smoke test cases distinct codes', () => {
    const unknownType = errorCodes(
      definition({ nodes: [{ id: 'n1', type: 'teleport', params: {}, next: null }] }),
    );
    const missingParam = errorCodes(
      definition({
        nodes: [{ id: 'n1', type: 'notify', params: { channel: 'chat' }, next: null }],
      }),
    );
    const danglingNext = errorCodes(
      definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: 1 }, next: 'ghost' }] }),
    );
    expect(unknownType).toEqual(['invalid_node_type']);
    expect(missingParam).toEqual(['missing_required_param', 'missing_required_param']);
    expect(danglingNext).toEqual(['dangling_reference']);
  });

  it('REQ-071: an unknown node type with no params gets invalid_node_type, not a schema error', () => {
    expect(errorCodes(definition({ nodes: [{ id: 'n1', type: 'teleport', next: null }] }))).toEqual(
      ['invalid_node_type'],
    );
  });

  it('REQ-003: rejects a dangling entry and dangling branches', () => {
    expect(errorCodes(definition({ entry: 'ghost' }))).toEqual(['dangling_entry']);
    expect(errorCodes(definition({ entry: '', nodes: [] }))).toEqual(['dangling_entry']);
    const cond = definition({
      nodes: [
        {
          id: 'n1',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'ghost',
          on_false: null,
        },
      ],
    });
    const result = validateDefinition(cond, catalog);
    const errors = result.ok ? [] : result.errors;
    expect(errors.map((e) => [e.code, e.path])).toEqual([
      ['dangling_reference', 'nodes.0.on_true'],
    ]);
    expect(errors.map((e) => e.message).join()).toContain('ghost');
  });

  it('REQ-003: rejects a missing param on a node that has no params object', () => {
    expect(errorCodes(definition({ nodes: [{ id: 'n1', type: 'delay', next: null }] }))).toEqual([
      'missing_required_param',
    ]);
  });

  it('REQ-003: rejects a bad enum value, a wrong param type and an unknown param', () => {
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'notify', params: { ...notify, channel: 'sms' }, next: null }],
        }),
      ),
    ).toEqual(['invalid_enum_value']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: '5' }, next: null }] }),
      ),
    ).toEqual(['invalid_param_type']);
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'delay', params: { seconds: 5, jitter: 1 }, next: null }],
        }),
      ),
    ).toEqual(['unknown_param']);
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'http_request',
              params: { method: 'GET', url: 'http://x', headers: [] },
              next: null,
            },
          ],
        }),
      ),
    ).toEqual(['invalid_param_type']);
  });

  it('REQ-003: treats an empty required string as missing and a negative number as invalid', () => {
    expect(
      errorCodes(
        definition({
          nodes: [
            { id: 'n1', type: 'http_request', params: { method: 'GET', url: ' ' }, next: null },
          ],
        }),
      ),
    ).toEqual(['missing_required_param']);
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'order_action',
              params: { action: 'refund', order_id: '' },
              next: null,
            },
          ],
        }),
      ),
    ).toEqual(['missing_required_param']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: -5 }, next: null }] }),
      ),
    ).toEqual(['invalid_param_type']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'delay', params: { seconds: 0 }, next: null }] }),
      ),
    ).toEqual([]);
  });

  it('REQ-003: rejects an output_schema that does not compile', () => {
    const ai = (schema: unknown): WorkflowDefinition =>
      definition({
        nodes: [
          { id: 'n1', type: 'ai', params: { prompt: 'p', output_schema: schema }, next: null },
        ],
      });
    expect(errorCodes(ai({ type: 'object', properties: { c: { enum: ['a'] } } }))).toEqual([]);
    expect(errorCodes(ai({ type: 'objekt' }))).toEqual(['invalid_output_schema']);
    expect(errorCodes(ai({ type: 'object', requried: ['c'] }))).toEqual(['invalid_output_schema']);
    // An async validator returns a Promise, which would read as valid (D-085).
    expect(errorCodes(ai({ $async: true, type: 'object' }))).toEqual(['invalid_output_schema']);
  });

  it('REQ-003: rejects duplicate node ids and edges a node type cannot have', () => {
    expect(
      errorCodes(
        definition({
          nodes: [
            { id: 'n1', type: 'delay', params: { seconds: 1 }, next: null },
            { id: 'n1', type: 'delay', params: { seconds: 1 }, next: null },
          ],
        }),
      ),
    ).toEqual(['duplicate_node_id']);
    expect(
      errorCodes(
        definition({
          nodes: [{ id: 'n1', type: 'notify', params: notify, next: null, on_true: null }],
        }),
      ),
    ).toEqual(['invalid_edge']);
    const condParams = { left: '1', op: 'equals', right: '1' };
    expect(
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'condition',
              params: condParams,
              next: null,
              on_true: null,
              on_false: null,
            },
          ],
        }),
      ),
    ).toEqual(['invalid_edge']);
    expect(
      errorCodes(
        definition({ nodes: [{ id: 'n1', type: 'condition', params: condParams, on_true: null }] }),
      ),
    ).toEqual(['invalid_edge']);
  });

  it('REQ-003: checks the trigger against the catalog', () => {
    expect(errorCodes(definition({ trigger: { type: 'carrier_pigeon' } }))).toEqual([
      'invalid_trigger_type',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook' } }))).toEqual([
      'missing_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook', secret: '' } }))).toEqual([
      'missing_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'manual', secret: 's' } }))).toEqual([
      'unknown_trigger_config',
    ]);
    expect(errorCodes(definition({ trigger: { type: 'webhook', secret: 's' } }))).toEqual([]);
  });

  it('REQ-003: accepts a schedule trigger with a five-field cron and rejects any other cron', () => {
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * * MON' } }))).toEqual(
      [],
    );
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '*/5 * * * *' } }))).toEqual(
      [],
    );
    expect(errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * *' } }))).toEqual([
      'invalid_cron',
    ]);
    expect(
      errorCodes(definition({ trigger: { type: 'schedule', cron: '0 9 * * 1; rm' } })),
    ).toEqual(['invalid_cron']);
  });

  it('REQ-233: with schedules on, the cron must compile in its zone and the policies are enums', () => {
    const issues = (
      trigger: Record<string, unknown>,
      options: ValidateOptions = { schedules: true },
    ) => {
      const result = validateDefinition(definition({ trigger }), catalog, options);
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    const daily = { type: 'schedule', cron: '0 9 * * *' };
    expect(
      issues({ ...daily, timezone: 'Europe/Berlin', overlap: 'allow', catch_up: 'none' }),
    ).toEqual([]);
    expect(issues({ ...daily, cron: '61 9 * * *' })).toEqual([['invalid_cron', 'trigger.cron']]);
    expect(issues({ ...daily, timezone: 'Mars/Olympus' })).toEqual([
      ['invalid_cron', 'trigger.timezone'],
    ]);
    expect(issues({ ...daily, overlap: 'queue', catch_up: 'all' })).toEqual([
      ['invalid_enum_value', 'trigger.overlap'],
      ['invalid_enum_value', 'trigger.catch_up'],
    ]);
    // Without the flag, the v1 rule stands: the extra keys are unknown config.
    expect(issues({ ...daily, timezone: 'UTC' }, {})).toEqual([
      ['unknown_trigger_config', 'trigger.timezone'],
    ]);
    // Only a schedule takes them.
    expect(issues({ type: 'manual', overlap: 'skip' })).toEqual([
      ['unknown_trigger_config', 'trigger.overlap'],
    ]);
  });

  it('REQ-265: priority needs RELAY_PRIORITY, works on any trigger, and is high or normal', () => {
    const issues = (trigger: Record<string, unknown>, options: ValidateOptions) => {
      const result = validateDefinition(definition({ trigger }), catalog, options);
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    const on = { priority: true };
    expect(issues({ type: 'manual', priority: 'high' }, on)).toEqual([]);
    expect(issues({ type: 'manual', priority: 'normal' }, on)).toEqual([]);
    expect(issues({ type: 'webhook', secret: 'whsec_1', priority: 'high' }, on)).toEqual([]);
    expect(issues({ type: 'manual', priority: 'low' }, on)).toEqual([
      ['invalid_enum_value', 'trigger.priority'],
    ]);
    // Off (and so under graded), a v1 definition can't carry it.
    expect(issues({ type: 'manual', priority: 'high' }, {})).toEqual([
      ['unknown_trigger_config', 'trigger.priority'],
    ]);
  });

  it('REQ-264: concurrency needs RELAY_CONCURRENCY_KEYS, a limit of 1 to 1000 and a key from trigger.body only', () => {
    const issues = (concurrency: unknown, options: ValidateOptions) => {
      const result = validateDefinition(
        definition({ trigger: { type: 'manual', concurrency } }),
        catalog,
        options,
      );
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    const on = { concurrencyKeys: true };
    expect(issues({ key: '{{trigger.body.tenant_id}}', limit: 3 }, on)).toEqual([]);
    expect(issues({ key: 'all-refunds', limit: 1 }, on)).toEqual([]);
    expect(
      issues({ key: 'org-{{trigger.body.org}}-{{trigger.body.region}}', limit: 1000 }, on),
    ).toEqual([]);
    for (const limit of [0, 1001, 2.5, -1]) {
      expect(issues({ key: 'k', limit }, on)).toEqual([
        ['invalid_param_type', 'trigger.concurrency.limit'],
      ]);
    }
    expect(issues({ key: ' ', limit: 1 }, on)).toEqual([
      ['invalid_param_type', 'trigger.concurrency.key'],
    ]);
    expect(issues({ key: 'k'.repeat(201), limit: 1 }, on)).toEqual([
      ['invalid_param_type', 'trigger.concurrency.key'],
    ]);
    // Read before any step runs, so a node's output can't be in it; no expressions either.
    expect(issues({ key: '{{nodes.n1.output.id}}', limit: 1 }, on)).toEqual([
      ['invalid_template', 'trigger.concurrency.key'],
    ]);
    expect(issues({ key: '{{trigger.body.a || trigger.body.b}}', limit: 1 }, on)).toEqual([
      ['invalid_template', 'trigger.concurrency.key'],
    ]);
    // Off (and so under graded), a v1 definition can't carry it.
    expect(issues({ key: 'k', limit: 1 }, {})).toEqual([
      ['unknown_trigger_config', 'trigger.concurrency'],
    ]);
  });

  it('REQ-266: throttle needs RELAY_THROTTLE_KEYS, a limit of 1 to 10000, a period of 1 s to a day and a key from trigger.body only', () => {
    const issues = (throttle: unknown, options: ValidateOptions) => {
      const result = validateDefinition(
        definition({ trigger: { type: 'manual', throttle } }),
        catalog,
        options,
      );
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    const on = { throttleKeys: true };
    expect(
      issues({ key: '{{trigger.body.customer_id}}', limit: 10, period_seconds: 60 }, on),
    ).toEqual([]);
    expect(issues({ key: 'vendor', limit: 10_000, period_seconds: 86_400 }, on)).toEqual([]);
    expect(issues({ key: 'vendor', limit: 1, period_seconds: 1 }, on)).toEqual([]);
    for (const limit of [0, 10_001, 1.5]) {
      expect(issues({ key: 'k', limit, period_seconds: 60 }, on)).toEqual([
        ['invalid_param_type', 'trigger.throttle.limit'],
      ]);
    }
    for (const period of [0, 86_401, 0.5]) {
      expect(issues({ key: 'k', limit: 1, period_seconds: period }, on)).toEqual([
        ['invalid_param_type', 'trigger.throttle.period_seconds'],
      ]);
    }
    expect(issues({ key: '', limit: 1, period_seconds: 1 }, on)).toEqual([
      ['invalid_param_type', 'trigger.throttle.key'],
    ]);
    expect(issues({ key: '{{nodes.n1.output.id}}', limit: 1, period_seconds: 1 }, on)).toEqual([
      ['invalid_template', 'trigger.throttle.key'],
    ]);
    // Its own flag: the concurrency flag alone doesn't allow it, and graded has neither.
    expect(issues({ key: 'k', limit: 1, period_seconds: 1 }, { concurrencyKeys: true })).toEqual([
      ['unknown_trigger_config', 'trigger.throttle'],
    ]);
  });

  it('REQ-571: a redaction block publishes with real paths and known patterns, and is refused otherwise', () => {
    const issues = (redaction: unknown) => {
      const result = validateDefinition(definition({ redaction }), catalog, {});
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    expect(
      issues({ paths: ['trigger.body.email', 'nodes.n1.output.*'], patterns: ['email', 'card'] }),
    ).toEqual([]);
    expect(issues({ paths: ['nodes.gone.output.x', 'trigger.secret'], patterns: ['ssn'] })).toEqual(
      [
        ['invalid_redaction', 'redaction.paths.0'],
        ['invalid_redaction', 'redaction.paths.1'],
        ['invalid_redaction', 'redaction.patterns.0'],
      ],
    );
    // Its shape is fixed: an unknown key is a parse error, not something ignored.
    expect(parseDefinition({ ...definition({}), redaction: { fields: [] } }).ok).toBe(false);
  });

  it('REQ-238: on_failure needs RELAY_FAILURE_ROUTING, takes no config and never chains', () => {
    const issues = (overrides: Record<string, unknown>, options: ValidateOptions) => {
      const result = validateDefinition(definition(overrides), catalog, options);
      return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
    };
    const on = { failureRouting: true };
    // A handler: started only by Relay, when a run of a workflow that names it fails.
    expect(issues({ trigger: { type: 'on_failure' } }, on)).toEqual([]);
    expect(issues({ trigger: { type: 'on_failure', secret: 's', cron: '* * * * *' } }, on)).toEqual(
      [
        ['unknown_trigger_config', 'trigger.secret'],
        ['unknown_trigger_config', 'trigger.cron'],
      ],
    );
    // A failing workflow names its handler.
    expect(issues({ on_failure: { workflow_id: 'wf_handler' } }, on)).toEqual([]);
    expect(issues({ on_failure: { workflow_id: 'wf_test' } }, on)).toEqual([
      ['invalid_on_failure', 'on_failure.workflow_id'],
    ]);
    // No chains: a handler that fails lands in the dead-letter view, not another handler.
    expect(
      issues({ trigger: { type: 'on_failure' }, on_failure: { workflow_id: 'wf_other' } }, on),
    ).toEqual([['invalid_on_failure', 'on_failure']]);
    // Off (and so under graded), neither exists.
    expect(issues({ trigger: { type: 'on_failure' } }, {})).toEqual([
      ['unknown_trigger_config', 'trigger.type'],
    ]);
    expect(issues({ on_failure: { workflow_id: 'wf_handler' } }, {})).toEqual([
      ['invalid_on_failure', 'on_failure'],
    ]);
  });

  it('REQ-238: a handler takes no trigger config even with other flags enabled', () => {
    const config = {
      secret: 'secret',
      cron: '* * * * *',
      signing_secret: 'KEY',
      dedupe: false,
      timezone: 'UTC',
      overlap: 'allow',
      catch_up: 'once',
      priority: 'high',
    };
    const result = validateDefinition(
      definition({ trigger: { type: 'on_failure', ...config } }),
      catalog,
      {
        failureRouting: true,
        priority: true,
        schedules: true,
        secrets: true,
        webhookDedupe: true,
      },
    );
    expect(result.ok ? [] : result.errors.map((e) => [e.code, e.path])).toEqual(
      Object.keys(config).map((key) => ['unknown_trigger_config', `trigger.${key}`]),
    );
  });

  it('REQ-238: on_failure parses only as { workflow_id }', () => {
    const base = {
      id: 'wf_test',
      name: 'Test',
      trigger: { type: 'manual' },
      entry: 'n1',
      limits: { max_steps: 5 },
      nodes: [{ id: 'n1', type: 'notify', params: notify, next: null }],
    };
    expect(parseDefinition({ ...base, on_failure: { workflow_id: '' } }).ok).toBe(false);
    expect(parseDefinition({ ...base, on_failure: { workflow_id: 'x'.repeat(101) } }).ok).toBe(
      false,
    );
    expect(parseDefinition({ ...base, on_failure: { workflow_id: 'wf_a', extra: 1 } }).ok).toBe(
      false,
    );
    expect(parseDefinition({ ...base, on_failure: { workflow_id: 'wf_a' } }).ok).toBe(true);
  });

  it('REQ-003: reports every problem, with the first one first', () => {
    const result = validateDefinition(
      definition({
        trigger: { type: 'webhook' },
        entry: 'ghost',
        nodes: [{ id: 'n1', type: 'teleport', params: {}, next: 'nowhere' }],
      }),
      catalog,
    );
    expect(result.ok ? [] : result.errors.map((e) => [e.code, e.path])).toEqual([
      ['missing_trigger_config', 'trigger.secret'],
      ['dangling_entry', 'entry'],
      ['invalid_node_type', 'nodes.0.type'],
      ['dangling_reference', 'nodes.0.next'],
    ]);
  });

  it('REQ-003: warns, without rejecting, when a sensitive node is reachable with no approval before it', () => {
    const refund = { action: 'refund', order_id: 'o1' };
    const ungated = validateDefinition(
      definition({ nodes: [{ id: 'n1', type: 'order_action', params: refund, next: null }] }),
      catalog,
    );
    expect(ungated.ok).toBe(true);
    expect(ungated.warnings.map((w) => [w.code, w.path])).toEqual([
      ['approval_path_missing', 'nodes.0'],
    ]);
    expect(ungated.warnings[0]?.message).toContain('n1');

    const gatedOnOneBranch = definition({
      nodes: [
        {
          id: 'n1',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'gate',
          on_false: 'pay',
        },
        { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
        { id: 'pay', type: 'order_action', params: refund, next: null },
      ],
    });
    expect(validateDefinition(gatedOnOneBranch, catalog)).toMatchObject({
      ok: true,
      warnings: [{ path: 'nodes.2' }],
    });

    const unreachable = definition({
      nodes: [
        { id: 'n1', type: 'notify', params: notify, next: null },
        { id: 'pay', type: 'order_action', params: refund, next: null },
      ],
    });
    expect(validateDefinition(unreachable, catalog)).toEqual({ ok: true, warnings: [] });
  });

  it('REQ-140: rejects a template that names a node the workflow does not have, like the pack validator', () => {
    const result = validateDefinition(
      definition({
        nodes: [
          {
            id: 'n1',
            type: 'notify',
            params: { channel: 'chat', to: '#x', message: 'got {{nodes.ghost.output.body}}' },
            next: null,
          },
        ],
      }),
      catalog,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => [e.code, e.path])).toEqual([
        ['dangling_reference', 'nodes.0.params.message'],
      ]);
      expect(result.errors[0].message).toContain('ghost');
    }
  });

  it('REQ-140: rejects expressions and roots outside trigger.body and nodes.<id>.output', () => {
    const bad = (message: string): string[] =>
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'notify',
              params: { channel: 'chat', to: '#x', message },
              next: null,
            },
          ],
        }),
      );
    expect(bad('{{ trigger.body.a | upper }}')).toEqual(['invalid_template']);
    expect(bad('{{trigger.body.a + 1}}')).toEqual(['invalid_template']);
    expect(bad('{{trigger.headers.secret}}')).toEqual(['invalid_template']);
    expect(bad('{{env.AI_API_KEY}}')).toEqual(['invalid_template']);
    expect(bad('{{nodes.n1.input}}')).toEqual(['invalid_template']);
    expect(bad('{{}}')).toEqual(['invalid_template']);
    expect(bad('{{ trigger.body }} and {{nodes.n1.output.x}}')).toEqual([]);
  });

  it('REQ-140: checks strings at any depth in templatable object params, and skips the rest', () => {
    const http = (params: Record<string, unknown>): string[] =>
      errorCodes(
        definition({
          nodes: [
            {
              id: 'n1',
              type: 'http_request',
              params: { method: 'POST', url: 'http://x/{{trigger.body.id}}', ...params },
              next: null,
            },
          ],
        }),
      );
    expect(http({ body: { a: ['ok', { b: '{{nodes.nope.output}}' }] } })).toEqual([
      'dangling_reference',
    ]);
    expect(http({ headers: { 'x-a': '{{trigger.body.a}}' } })).toEqual([]);
    // Keys never resolve at run time, so a key is not a reference.
    expect(http({ body: { '{{nodes.nope.output}}': 1 } })).toEqual([]);

    const amount = errorCodes(
      definition({
        nodes: [
          {
            id: 'n1',
            type: 'order_action',
            params: { action: 'refund', order_id: 'o1', amount_usd: 1 },
            next: null,
          },
        ],
      }),
    );
    expect(amount).toEqual([]);

    // output_schema isn't templatable, so a template-looking string in it is left as written.
    const schema = errorCodes(
      definition({
        nodes: [
          {
            id: 'n1',
            type: 'ai',
            params: {
              prompt: 'classify {{trigger.body.text}}',
              output_schema: {
                type: 'object',
                description: '{{nodes.ghost.output}} {{ not a path }}',
                properties: { c: { type: 'string', enum: ['a'] } },
              },
            },
            next: null,
          },
        ],
      }),
    );
    expect(schema).toEqual([]);
  });

  it('REQ-141: warns when one approval would have to cover two sensitive steps (D-081)', () => {
    const refund = { action: 'refund', order_id: 'o1' };
    const twoAfterOne = validateDefinition(
      definition({
        entry: 'gate',
        nodes: [
          { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
          { id: 'pay', type: 'order_action', params: refund, next: 'replace' },
          {
            id: 'replace',
            type: 'order_action',
            params: { action: 'replacement', order_id: 'o1' },
            next: null,
          },
        ],
      }),
      catalog,
    );
    expect(twoAfterOne.ok).toBe(true);
    expect(twoAfterOne.warnings.map((w) => [w.code, w.path])).toEqual([
      ['approval_already_used', 'nodes.2'],
    ]);
    expect(twoAfterOne.warnings[0]?.message).toContain('replace');

    const gateEach = validateDefinition(
      definition({
        entry: 'g1',
        nodes: [
          { id: 'g1', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
          { id: 'pay', type: 'order_action', params: refund, next: 'g2' },
          { id: 'g2', type: 'approval', params: { message: 'ok?' }, next: 'replace' },
          {
            id: 'replace',
            type: 'order_action',
            params: { action: 'replacement', order_id: 'o1' },
            next: null,
          },
        ],
      }),
      catalog,
    );
    expect(gateEach).toEqual({ ok: true, warnings: [] });

    // A loop back through the gate gets a fresh approval each time round.
    const loop = validateDefinition(
      definition({
        entry: 'gate',
        nodes: [
          { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
          { id: 'pay', type: 'order_action', params: refund, next: 'gate' },
        ],
      }),
      catalog,
    );
    expect(loop).toEqual({ ok: true, warnings: [] });

    // A loop that skips the gate on the way back reaches pay again with the approval spent.
    const loopPastGate = validateDefinition(
      definition({
        entry: 'gate',
        nodes: [
          { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
          { id: 'pay', type: 'order_action', params: refund, next: 'wait' },
          { id: 'wait', type: 'delay', params: { seconds: 1 }, next: 'pay' },
        ],
      }),
      catalog,
    );
    expect(loopPastGate.warnings.map((w) => [w.code, w.path])).toEqual([
      ['approval_already_used', 'nodes.1'],
    ]);
  });

  it('REQ-209b: publish accepts a delay of exactly 30 days and rejects one second more', () => {
    const delay = (seconds: number) =>
      definition({
        nodes: [{ id: 'n1', type: 'delay', params: { seconds }, next: null }],
      });
    expect(validateDefinition(delay(MAX_DELAY_SECONDS), catalog).ok).toBe(true);
    const res = validateDefinition(delay(MAX_DELAY_SECONDS + 1), catalog);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toEqual([
        {
          code: 'invalid_param_type',
          path: 'nodes.0.params.seconds',
          message: `param "seconds" must be at most ${String(MAX_DELAY_SECONDS)} (30 days)`,
        },
      ]);
    }
  });
});

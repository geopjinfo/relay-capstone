import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REDACTED, TemplateManifest, flagOn, resolveProfile } from '@relay/contract';
import { loadCatalog } from '@relay/engine';
import { check, resolveConfig } from 'prettier';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_CEILING, simulateRequest } from '../../../packages/sandbox/src/index.js';
import {
  generateSeedManifests,
  readTemplates,
  serializeManifest,
  renderThumbnail,
  validationFor,
} from '../../../scripts/template-assets.js';

const manifest = {
  id: 'example',
  definition: {
    id: 'example',
    name: 'Example',
    trigger: { type: 'manual' },
    limits: { max_steps: 1 },
    entry: 'step',
    nodes: [{ id: 'step', type: 'notify', params: { 'a/b~c': [null] }, next: null }],
  },
  fields: [],
  samples: [{ name: 'Example', fixtures: {}, expected_status: 'succeeded' }],
};

describe('template assets', () => {
  it('REQ-340: every template directory contains a valid manifest with its own id', () => {
    const templates = readTemplates();
    expect(templates.length).toBeGreaterThanOrEqual(4);
    for (const { directory, manifest } of templates) {
      expect(manifest.id).toBe(directory);
    }
  });

  it('REQ-340: requires a strict manifest, complete samples and credential-free definitions', () => {
    expect(TemplateManifest.safeParse(manifest).success).toBe(true);
    expect(TemplateManifest.safeParse({ ...manifest, extra: true }).success).toBe(false);
    expect(TemplateManifest.safeParse({ ...manifest, id: '../outside' }).success).toBe(false);
    expect(TemplateManifest.safeParse({ ...manifest, samples: [] }).success).toBe(false);
    expect(
      TemplateManifest.safeParse({
        ...manifest,
        samples: [{ name: 'Stopped early', fixtures: {}, expected_status: 'stopped' }],
      }).success,
    ).toBe(false);
    expect(
      TemplateManifest.safeParse({
        ...manifest,
        samples: [
          { name: 'Stopped early', fixtures: { stop_after: 'step' }, expected_status: 'succeeded' },
        ],
      }).success,
    ).toBe(false);
    expect(
      TemplateManifest.safeParse({
        ...manifest,
        definition: { ...manifest.definition, trigger: { type: 'webhook', secret: 'example' } },
      }).success,
    ).toBe(false);
  });

  it.each(['/trigger/type', '/limits/max_steps', '/nodes/0/params/a~1b~0c/0'])(
    'REQ-340: accepts an existing editable field at %s',
    (pointer) => {
      expect(
        TemplateManifest.safeParse({ ...manifest, fields: [{ label: 'Field', pointer }] }).success,
      ).toBe(true);
    },
  );

  it('REQ-340: rejects literal credential headers and accepts redacted headers', () => {
    const headers = {
      Authorization: 'example',
      'Proxy-Authorization': 'example',
      cOoKiE: 'example',
      'X-Relay-Secret': 'example',
      'X-API-Key': 'example',
      'API-Key': 'example',
    };
    const withHeaders = (headers: Record<string, string>) => ({
      ...manifest,
      definition: {
        ...manifest.definition,
        nodes: [{ id: 'step', type: 'http_request', params: { headers }, next: null }],
      },
    });
    const result = TemplateManifest.safeParse(withHeaders(headers));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map(({ path }) => path)).toEqual(
        Object.keys(headers).map((name) => ['definition', 'nodes', 0, 'params', 'headers', name]),
      );
    }
    expect(
      TemplateManifest.safeParse(
        withHeaders({
          ...Object.fromEntries(Object.keys(headers).map((name) => [name, REDACTED])),
          Accept: 'application/json',
        }),
      ).success,
    ).toBe(true);
  });

  it.each([
    '',
    '#/trigger/type',
    '/entry',
    '/trigger',
    '/limits/max_steps_extra',
    '/nodes/0/next',
    '/nodes/0/params',
    '/nodes/01/params/a~1b~0c/0',
    '/nodes/1/params/a~1b~0c/0',
    '/nodes/0/params/a~1b~0c/00',
    '/nodes/0/params/a~1b~0c/-',
    '/nodes/0/params/a~1b~0c/length',
    '/nodes/0/params/a~1b~0c/0/x',
    '/nodes/0/params/a~2b',
    '/nodes/0/params/toString',
    '/nodes/0/params/__proto__',
  ])('REQ-340: refuses a pointer outside an existing editable field (%j)', (pointer) => {
    const result = TemplateManifest.safeParse({
      ...manifest,
      fields: [{ label: 'Field', pointer }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['fields', 0, 'pointer']);
  });

  it('REQ-340: all four checked-in seed manifests match generator output', async () => {
    const seeds = generateSeedManifests();
    expect(seeds).toHaveLength(4);
    const templates = readTemplates();
    for (const seed of seeds) {
      const template = templates.find(({ directory }) => directory === seed.id);
      if (!template) throw new Error(`Missing generated seed ${seed.id}`);
      const filepath = fileURLToPath(new URL('manifest.json', template.url));
      const generated = await serializeManifest(seed);
      expect(
        await check(generated, { ...(await resolveConfig(filepath)), filepath }),
        seed.id,
      ).toBe(true);
      expect(template.source, seed.id).toBe(generated);
    }
  });

  it('REQ-340: every sample reaches its declared terminal state in the simulator', async () => {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
    );
    const catalog = loadCatalog(raw);
    for (const { manifest } of readTemplates()) {
      for (const { name, fixtures, expected_status } of manifest.samples) {
        const context = `${manifest.id} / ${name}`;
        const result = await simulateRequest(
          catalog,
          { ...fixtures, definition: manifest.definition },
          // Only the flags the template lists are on, so a flag it needs but doesn't list fails.
          { validation: validationFor(manifest), stepCeiling: DEFAULT_STEP_CEILING },
        );
        if (!result.ok) {
          throw new Error(`${context}: simulation refused (${result.refusal.code})`);
        }
        expect(
          result.events.filter((event) => event.type === 'end'),
          context,
        ).toHaveLength(1);
        expect(result.events.at(-1), context).toMatchObject({
          type: 'end',
          status: expected_status,
        });
      }
    }
  });

  it('REQ-340: every checked-in thumbnail matches regeneration byte for byte', () => {
    for (const { directory, manifest, url } of readTemplates()) {
      const actual = readFileSync(new URL('thumbnail.svg', url));
      expect(actual.equals(Buffer.from(renderThumbnail(manifest))), directory).toBe(true);
    }
  });

  it('REQ-340: overlapping support triage branches use separate thumbnail lanes', () => {
    const triage = readTemplates().find(({ directory }) => directory === 'wf_support_triage');
    if (!triage) throw new Error('Missing support triage template');
    const thumbnail = renderThumbnail(triage.manifest);
    const routeToSupport = /<path d="M256 106 H(\d+) V258 H256"\/>/.exec(thumbnail);
    const refundToCustomer = /<path d="M256 182 H(\d+) V220 H256"\/>/.exec(thumbnail);
    expect(routeToSupport?.[1]).toBeDefined();
    expect(refundToCustomer?.[1]).toBeDefined();
    expect(routeToSupport?.[1]).not.toBe(refundToCustomer?.[1]);
  });

  it('REQ-340: templates are opt-in under production and unavailable under graded', () => {
    const flag = 'RELAY_TEMPLATES';
    const production = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    const enabled = resolveProfile({ RELAY_PROFILE: 'production', [flag]: 'true' }, 'api');
    const graded = resolveProfile({ RELAY_PROFILE: 'graded' }, 'api');
    if (!production.ok || !enabled.ok || !graded.ok) throw new Error('Profile resolution failed');
    expect(production.flags).toContainEqual(expect.objectContaining({ name: flag, value: false }));
    expect(flagOn(enabled.flags, flag)).toBe(true);
    expect(graded.flags.some(({ name }) => name === flag)).toBe(false);
    expect(resolveProfile({ RELAY_PROFILE: 'graded', [flag]: 'true' }, 'api').ok).toBe(false);
  });

  it('REQ-507: three showcases, ranked 1 to 3', () => {
    const showcases = readTemplates().flatMap(({ manifest }) =>
      manifest.showcase === undefined ? [] : [{ id: manifest.id, ...manifest.showcase }],
    );
    expect(showcases.map((s) => [s.rank, s.id]).sort()).toEqual([
      [1, 'wf_refund_once'],
      [2, 'wf_triage_guarded'],
      [3, 'wf_incident_rollback'],
    ]);
  });

  it('REQ-507: every showcase sends its side effects only after an approval, once each', async () => {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
    );
    const catalog = loadCatalog(raw);
    for (const { manifest } of readTemplates()) {
      if (manifest.showcase === undefined) continue;
      const happy = manifest.samples[0];
      if (happy === undefined) throw new Error(`${manifest.id} has no sample`);
      const result = await simulateRequest(
        catalog,
        { ...happy.fixtures, definition: manifest.definition },
        { validation: validationFor(manifest), stepCeiling: DEFAULT_STEP_CEILING },
      );
      if (!result.ok) throw new Error(`${manifest.id}: refused (${result.refusal.code})`);
      const steps = result.events.flatMap((e) => (e.type === 'step' ? [e] : []));
      const sending = steps.filter((e) => e.sent.length > 0);
      expect(sending.length, manifest.id).toBeGreaterThanOrEqual(2);
      // The run's first send comes after a person said yes, and no step sends twice.
      const firstApproval = result.events.findIndex((e) => e.type === 'approval');
      const firstSend = result.events.findIndex((e) => e.type === 'step' && e.sent.length > 0);
      expect(firstApproval, manifest.id).toBeGreaterThanOrEqual(0);
      expect(firstApproval, manifest.id).toBeLessThan(firstSend);
      expect(new Set(sending.map((e) => e.node_id)).size, manifest.id).toBe(sending.length);
      expect(result.events.at(-1), manifest.id).toMatchObject({ type: 'end', status: 'succeeded' });
    }
  });

  it('REQ-507: a credential header may be a $secret reference, and that needs RELAY_SECRETS', () => {
    const withHeader = (value: unknown) => ({
      ...manifest,
      definition: {
        ...manifest.definition,
        nodes: [
          { id: 'step', type: 'notify', params: { headers: { Authorization: value } }, next: null },
        ],
      },
    });
    const ref = withHeader({ $secret: 'GITHUB_TOKEN' });
    expect(TemplateManifest.safeParse({ ...ref, requires: ['RELAY_SECRETS'] }).success).toBe(true);
    // The template API hides a template whose required flags are off, so it must list them.
    expect(TemplateManifest.safeParse(ref).success).toBe(false);
    expect(TemplateManifest.safeParse(withHeader({ $secret: '1bad' })).success).toBe(false);
    expect(TemplateManifest.safeParse(withHeader({ $secret: 'A', extra: 1 })).success).toBe(false);
  });

  it('REQ-507: the guarded triage simulates with the input guard on and is refused with it off', async () => {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
    );
    const found = readTemplates().find((t) => t.manifest.id === 'wf_triage_guarded');
    if (found === undefined) throw new Error('wf_triage_guarded is missing');
    const { manifest: triage } = found;
    const [sample] = triage.samples;
    const request = { ...sample?.fixtures, definition: triage.definition };
    const on = await simulateRequest(loadCatalog(raw), request, {
      validation: validationFor(triage),
      stepCeiling: DEFAULT_STEP_CEILING,
    });
    expect(on.ok).toBe(true);
    const off = await simulateRequest(loadCatalog(raw), request, {
      validation: {},
      stepCeiling: DEFAULT_STEP_CEILING,
    });
    expect(off.ok ? null : off.refusal.code).toBe('invalid_guards');
    // Exactly what the definition needs, so the API doesn't hide it for a flag it doesn't use.
    expect(triage.requires).toEqual(['RELAY_AI_INPUT_GUARD']);
  });

  it('REQ-507: a guards block needs RELAY_AI_INPUT_GUARD in requires', () => {
    const guarded = {
      ...manifest,
      definition: { ...manifest.definition, guards: { ai_input: 'require_approval' } },
    };
    expect(TemplateManifest.safeParse(guarded).success).toBe(false);
    expect(
      TemplateManifest.safeParse({ ...guarded, requires: ['RELAY_AI_INPUT_GUARD'] }).success,
    ).toBe(true);
  });

  it('REQ-507: showcase ranks are unique', () => {
    const ranks = readTemplates().flatMap(({ manifest }) =>
      manifest.showcase === undefined ? [] : [manifest.showcase.rank],
    );
    expect(new Set(ranks).size).toBe(ranks.length);
  });
});

// REQ-469 part two: each vendor template takes the path its sample names, signed by its vendor.
describe('vendor-signed templates', () => {
  const routes: Record<string, Record<string, string[]>> = {
    github_issue_triage: {
      'High-priority bug pages on-call': ['page_oncall'],
      'Feature request goes to triage': ['post_triage'],
      'Setup ping ends quietly': [],
      'Edited issue ends quietly': [],
    },
    stripe_dispute_review: {
      'Large dispute is contested': ['notify_evidence'],
      'Large dispute is accepted': [],
      'Small dispute goes to finance': ['notify_finance'],
      'Other event ends quietly': [],
    },
    zendesk_ticket_triage: {
      'Urgent complaint is escalated': ['escalate'],
      'Question goes to support': ['post_support'],
    },
  };
  const SIDE_EFFECTS = new Set(['notify', 'order_action']);

  it.each(Object.keys(routes))(
    'REQ-469: %s is signed by its vendor and declares the flags it needs',
    (id) => {
      const template = readTemplates().find(({ directory }) => directory === id);
      if (!template) throw new Error(`Missing template ${id}`);
      const { trigger } = template.manifest.definition;
      expect(trigger.signature_scheme).toBe(id.split('_')[0]);
      expect(trigger.secret).toBe(REDACTED);
      expect(template.manifest.requires).toContain('RELAY_SECRETS');
      expect(template.manifest.fields.map(({ pointer }) => pointer)).toContain(
        '/trigger/signing_secret',
      );
    },
  );

  it('REQ-469: each vendor sample reaches exactly the side effects it names', async () => {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
    );
    const catalog = loadCatalog(raw);
    for (const [id, samples] of Object.entries(routes)) {
      const template = readTemplates().find(({ directory }) => directory === id);
      if (!template) throw new Error(`Missing template ${id}`);
      const types = new Map(template.manifest.definition.nodes.map((n) => [n.id, n.type]));
      expect(template.manifest.samples.map(({ name }) => name).sort(), id).toEqual(
        Object.keys(samples).sort(),
      );
      for (const { name, fixtures } of template.manifest.samples) {
        const result = await simulateRequest(
          catalog,
          { ...fixtures, definition: template.manifest.definition },
          { validation: validationFor(template.manifest), stepCeiling: DEFAULT_STEP_CEILING },
        );
        if (!result.ok) throw new Error(`${id} / ${name}: refused (${result.refusal.code})`);
        const effects = result.events.flatMap((event) =>
          event.type === 'step' &&
          event.status === 'succeeded' &&
          SIDE_EFFECTS.has(types.get(event.node_id) ?? '')
            ? [event.node_id]
            : [],
        );
        expect(effects, `${id} / ${name}`).toEqual(samples[name]);
        // An event a template ignores is decided before any model call, so injected text can't
        // talk its way past the filter.
        if (name.endsWith('ends quietly')) {
          const modelSteps = result.events.filter(
            (event) => event.type === 'step' && event.node_type === 'ai',
          );
          expect(modelSteps, `${id} / ${name}`).toEqual([]);
        }
      }
    }
  });

  it('REQ-469: a manifest must declare the flags its signed trigger needs', () => {
    const signed = {
      ...manifest,
      definition: {
        ...manifest.definition,
        trigger: {
          type: 'webhook',
          secret: REDACTED,
          signing_secret: 'HOOK',
          signature_scheme: 'github',
          dedupe: true,
        },
      },
    };
    const missing = TemplateManifest.safeParse(signed);
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(missing.error.issues.map(({ message }) => message)).toEqual([
        'signing_secret needs RELAY_SECRETS',
        'dedupe needs RELAY_TRIGGER_IDEMPOTENCY',
      ]);
    }
    expect(
      TemplateManifest.safeParse({
        ...signed,
        requires: ['RELAY_SECRETS', 'RELAY_TRIGGER_IDEMPOTENCY'],
      }).success,
    ).toBe(true);
    const off = { ...signed.definition.trigger, dedupe: false };
    expect(
      TemplateManifest.safeParse({
        ...signed,
        definition: { ...signed.definition, trigger: off },
        requires: ['RELAY_SECRETS'],
      }).success,
    ).toBe(false);
    expect(TemplateManifest.safeParse({ ...manifest, requires: ['RELAY_NOPE'] }).success).toBe(
      false,
    );
  });
});

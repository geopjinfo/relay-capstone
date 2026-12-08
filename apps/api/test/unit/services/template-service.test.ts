import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import { loadTemplates, type StoredTemplate } from '../../../src/lib/template-store.js';
import { buildDraft } from '../../../src/services/template-service.js';

const dir = new URL('../../../../../templates/', import.meta.url);
const store = loadTemplates(dir);
const pinned = () => 'pinned-secret-0123456789abcdef';

function currentAt(root: unknown, pointer: string): unknown {
  let at = root;
  for (const token of pointer.slice(1).split('/')) at = Reflect.get(Object(at), token);
  return at;
}

function template(id: string) {
  const t = store.get(id);
  if (t === undefined) throw new Error(`missing template ${id}`);
  return t;
}

describe('template drafts (REQ-341)', () => {
  it('REQ-341: loads the checked-in templates in id order', () => {
    expect(store.list().map((t) => t.manifest.id)).toEqual([
      'content_moderation',
      'damaged_item_replacement',
      'deploy_approval',
      'discount_approval',
      'github_issue_triage',
      'incident_alert_triage',
      'invoice_approval',
      'lead_qualification',
      'new_hire_onboarding',
      'onboarding_with_subworkflows',
      'order_equipment',
      'order_fraud_hold',
      'provision_accounts',
      'refund_risk_check',
      'research_agent',
      'scheduled_health_check',
      'signup_enrichment',
      'stripe_dispute_review',
      'support_agent_guardrails',
      'wait_for_photo',
      'wf_expense_approval',
      'wf_incident_rollback',
      'wf_refund_once',
      'wf_runaway',
      'wf_slow_fulfillment',
      'wf_support_triage',
      'wf_triage_guarded',
      'zendesk_ticket_triage',
    ]);
  });

  it('REQ-341: fills a redacted webhook secret with a generated one and reports it once', () => {
    const built = buildDraft(template('wf_support_triage'), {}, pinned);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.webhookSecret).toBe(pinned());
    expect(built.value.definition.trigger).toMatchObject({ type: 'webhook', secret: pinned() });
    expect(JSON.stringify(built.value.definition)).not.toContain(REDACTED);
  });

  it('REQ-341: a chosen secret is used and never echoed back', () => {
    const built = buildDraft(
      template('wf_support_triage'),
      { webhook_secret: 'my-own-secret-of-24-chars' },
      pinned,
    );
    expect(built.ok && built.value.webhookSecret).toBe(null);
    expect(built.ok && built.value.definition.trigger).toMatchObject({
      secret: 'my-own-secret-of-24-chars',
    });
  });

  it('REQ-341: sets only declared fields and leaves the template itself untouched', () => {
    const t = template('wf_runaway');
    const before = JSON.stringify(t.manifest.definition);
    const built = buildDraft(t, { values: { '/limits/max_steps': 7 }, name: 'Mine' }, pinned);
    expect(built.ok && built.value.definition.limits.max_steps).toBe(7);
    expect(built.ok && built.value.definition.name).toBe('Mine');
    expect(JSON.stringify(t.manifest.definition)).toBe(before);
    const refused = buildDraft(t, { values: { '/entry': 'x' } }, pinned);
    expect(!refused.ok && refused.error.details?.[0]?.path).toBe('body.values./entry');
  });

  it('REQ-341: refuses a secret on a manual trigger and a value the definition schema rejects', () => {
    const secret = buildDraft(template('wf_runaway'), { webhook_secret: 'x'.repeat(20) }, pinned);
    expect(!secret.ok && secret.error.details?.[0]?.path).toBe('body.webhook_secret');
    const bad = buildDraft(
      template('wf_runaway'),
      { values: { '/limits/max_steps': 'many' } },
      pinned,
    );
    expect(!bad.ok && bad.error.code).toBe('invalid_request');
    expect(!bad.ok && bad.error.details?.[0]?.path).toBe('body.values./limits/max_steps');
  });

  it('REQ-341: a manifest whose id differs from its directory stops loading', () => {
    const root = mkdtempSync(join(tmpdir(), 'tpl-'));
    mkdirSync(join(root, 'wf_other'));
    writeFileSync(
      join(root, 'wf_other', 'manifest.json'),
      readFileSync(new URL('wf_runaway/manifest.json', dir)),
    );
    writeFileSync(join(root, 'wf_other', 'thumbnail.svg'), '<svg/>');
    expect(() => loadTemplates(pathToFileURL(`${root}/`))).toThrow(/doesn't match its directory/);
  });

  it('REQ-341: a manifest that is not valid stops loading and names its directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'tpl-'));
    mkdirSync(join(root, 'wf_broken'));
    writeFileSync(join(root, 'wf_broken', 'manifest.json'), '{"id":"wf_broken"}');
    writeFileSync(join(root, 'wf_broken', 'thumbnail.svg'), '<svg/>');
    expect(() => loadTemplates(pathToFileURL(`${root}/`))).toThrow(
      /wf_broken: manifest.json is invalid/,
    );
    writeFileSync(join(root, 'wf_broken', 'manifest.json'), '{not json');
    expect(() => loadTemplates(pathToFileURL(`${root}/`))).toThrow(
      /wf_broken: manifest.json can't be read/,
    );
  });

  it('REQ-341: the webhook secret field takes a secret under the same length rule as webhook_secret', () => {
    const t = template('wf_support_triage');
    const short = buildDraft(t, { values: { '/trigger/secret': 'a' } }, pinned);
    expect(!short.ok && short.error.details?.[0]?.path).toBe('body.values./trigger/secret');
    const both = buildDraft(
      t,
      { values: { '/trigger/secret': 'x'.repeat(20) }, webhook_secret: 'y'.repeat(20) },
      pinned,
    );
    expect(!both.ok && both.error.details?.[0]?.path).toBe('body.values./trigger/secret');
    const set = buildDraft(t, { values: { '/trigger/secret': 'x'.repeat(20) } }, pinned);
    expect(set.ok && set.value.webhookSecret).toBe(null);
    expect(set.ok && set.value.definition.trigger).toMatchObject({ secret: 'x'.repeat(20) });
  });

  it('REQ-344: a credential header field takes a secret-store reference in place of the token', () => {
    const t = template('deploy_approval');
    const reference = { $secret: 'DEPLOY_TOKEN' };
    const built = buildDraft(
      t,
      { values: { '/nodes/2/params/headers/Authorization': reference } },
      pinned,
    );
    expect(built.ok, JSON.stringify(built)).toBe(true);
    if (!built.ok) return;
    expect(built.value.definition.nodes[2]?.params?.['headers']).toMatchObject({
      Authorization: reference,
    });
    const left = buildDraft(t, {}, pinned);
    expect(!left.ok && left.error.details?.map((d) => d.path)).toEqual([
      'body.values./nodes/2/params/headers/Authorization',
    ]);
  });

  it('REQ-341: every field a template lists is accepted with a value of its current type', () => {
    // A credential header ships as the placeholder, so it gets a header-shaped string.
    const valueFor = (t: StoredTemplate, pointer: string): unknown => {
      if (pointer === '/trigger/secret') return 'z'.repeat(24);
      const current = currentAt(t.manifest.definition, pointer);
      return current === REDACTED ? 'Bearer placeholder-value' : current;
    };
    for (const t of store.list()) {
      const values = Object.fromEntries(
        t.manifest.fields.map((f) => [f.pointer, valueFor(t, f.pointer)]),
      );
      const built = buildDraft(t, { values }, pinned);
      expect(built.ok, `${t.manifest.id}: ${JSON.stringify(built)}`).toBe(true);
    }
  });

  it('REQ-341: a placeholder the caller leaves unset is refused, never stored', () => {
    const t = template('wf_runaway');
    const definition = structuredClone(t.manifest.definition);
    const first = definition.nodes[0];
    if (first === undefined) throw new Error('wf_runaway has no steps');
    const withPlaceholder = {
      ...t,
      manifest: {
        ...t.manifest,
        definition: {
          ...definition,
          nodes: [
            { ...first, params: { ...first.params, token: REDACTED } },
            ...definition.nodes.slice(1),
          ],
        },
      },
    };
    const built = buildDraft(withPlaceholder, {}, pinned);
    expect(!built.ok && built.error.details?.map((d) => d.path)).toEqual([
      'body.values./nodes/0/params/token',
    ]);
  });
});

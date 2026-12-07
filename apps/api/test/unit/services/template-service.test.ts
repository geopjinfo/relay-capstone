import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import { loadTemplates } from '../../../src/lib/template-store.js';
import { buildDraft } from '../../../src/services/template-service.js';

const dir = new URL('../../../../../templates/', import.meta.url);
const store = loadTemplates(dir);
const pinned = () => 'pinned-secret-0123456789abcdef';

function template(id: string) {
  const t = store.get(id);
  if (t === undefined) throw new Error(`missing template ${id}`);
  return t;
}

describe('template drafts (REQ-341)', () => {
  it('REQ-341: loads the four checked-in templates in id order', () => {
    expect(store.list().map((t) => t.manifest.id)).toEqual([
      'wf_expense_approval',
      'wf_runaway',
      'wf_slow_fulfillment',
      'wf_support_triage',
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
});

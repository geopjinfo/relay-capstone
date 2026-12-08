import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';
import { describe, expect, it } from 'vitest';
import { templateCards, withTemplates } from '../../plugins/template-cards.js';
import { NOT_SHOWN, shownTemplateIds, TEAM_OF, TEAMS } from '../../plugins/templates.js';

const indexPath = fileURLToPath(new URL('../../index.html', import.meta.url));
const html = readFileSync(indexPath, 'utf8');
const cards = templateCards();

async function recorded(): Promise<string> {
  const options = (await prettier.resolveConfig(indexPath)) ?? {};
  return prettier.format(withTemplates(html, cards), { ...options, filepath: indexPath });
}

const clean = (t: string): string =>
  t
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('template showcase (REQ-395)', () => {
  it('REQ-395: the page holds the cards as the manifests make them (templates:record)', async () => {
    const fresh = await recorded();
    if (process.env['RELAY_RECORD_TEMPLATES'] === '1') writeFileSync(indexPath, fresh);
    else expect(html).toBe(fresh);
  });

  it('REQ-395: every template but the two demo flows gets one card, placed in a team', () => {
    const ids = shownTemplateIds();
    expect(cards.map((c) => c.id).toSorted()).toEqual(ids);
    expect(ids).not.toContain('wf_runaway');
    expect(ids).not.toContain('wf_slow_fulfillment');
    expect([...NOT_SHOWN].toSorted()).toEqual(['wf_runaway', 'wf_slow_fulfillment']);
    for (const card of cards) expect(TEAMS).toContain(TEAM_OF[card.id]);
    for (const team of TEAMS) expect(cards.some((c) => c.team === team)).toBe(true);
  });

  it('REQ-395: the showcase templates lead, in rank order', () => {
    expect(cards.slice(0, 3).map((c) => c.id)).toEqual([
      'wf_refund_once',
      'wf_triage_guarded',
      'wf_incident_rollback',
    ]);
  });

  it('REQ-395: each card has its thumbnail, team, name and plain-English narration', () => {
    const invoice = cards.find((c) => c.id === 'invoice_approval');
    expect(invoice?.html).toContain('<img src="/templates/invoice_approval.svg" alt=""');
    expect(invoice?.html).toContain('data-team="finance"');
    const text = clean(invoice?.html ?? '');
    expect(text).toContain('Finance');
    expect(text).toContain('Invoice approval with AI extraction');
    expect(text).toContain('How it runs');
    expect(text).toContain('Starts when a webhook arrives.');
    expect(text).toMatch(/If yes/);
  });

  it('REQ-395: text from a manifest is escaped, never markup', () => {
    for (const card of cards) {
      expect(card.html).not.toMatch(/<(script|style|iframe)\b/i);
      expect(card.html).not.toMatch(/\son[a-z]+=/i);
    }
  });

  it('REQ-395: a template with no team stops the build until it is placed', () => {
    expect(() =>
      shownTemplateIds(fileURLToPath(new URL('./fixtures/templates', import.meta.url))),
    ).toThrow(/no team in the site's showcase: brand_new_flow/);
  });
});

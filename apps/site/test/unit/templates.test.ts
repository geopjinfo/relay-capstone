import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TemplateManifest } from '@relay/contract';
import * as prettier from 'prettier';
import { describe, expect, it } from 'vitest';
import { cardOf, templateCards, withTemplates } from '../../plugins/template-cards.js';
import {
  NOT_SHOWN,
  shownTemplateIds,
  TEAM_OF,
  TEAMS,
  templatesDir,
  thumbnailRoute,
} from '../../plugins/templates.js';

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
    const names = cards.slice(3).map((c) => clean(/<h3>([\s\S]*?)<\/h3>/.exec(c.html)?.[1] ?? ''));
    expect(names).toEqual(names.toSorted((a, b) => a.localeCompare(b)));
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
    const real = TemplateManifest.parse(
      JSON.parse(readFileSync(join(templatesDir(), 'invoice_approval', 'manifest.json'), 'utf8')),
    );
    const hostile = TemplateManifest.parse({
      ...real,
      why: '</p><a href="//evil.test">win</a> & more',
      definition: { ...real.definition, name: '<img src=x onerror=alert(1)>' },
    });
    const { html: card } = cardOf('invoice_approval', 'finance', hostile);
    expect(card).toContain('<h3>&lt;img src=x onerror=alert(1)&gt;</h3>');
    expect(card).toContain(
      '<p>&lt;/p&gt;&lt;a href=&quot;//evil.test&quot;&gt;win&lt;/a&gt; &amp; more</p>',
    );
    expect(card).not.toMatch(/<a\b|<img src=x/);
  });

  it('REQ-395: a team entry for a template that is gone stops the build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-templates-'));
    try {
      for (const id of [...Object.keys(TEAM_OF), ...NOT_SHOWN])
        if (id !== 'order_equipment') mkdirSync(join(dir, id));
      expect(() => shownTemplateIds(dir)).toThrow(/name missing templates: order_equipment/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-395: a template with no team stops the build until it is placed', () => {
    expect(() =>
      shownTemplateIds(fileURLToPath(new URL('./fixtures/templates', import.meta.url))),
    ).toThrow(/no team in the site's showcase: brand_new_flow/);
  });

  it('REQ-395: a team entry for a demo flow that is never shown stops the build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-templates-'));
    try {
      for (const id of [...Object.keys(TEAM_OF), ...NOT_SHOWN]) mkdirSync(join(dir, id));
      const [demo] = [...NOT_SHOWN];
      if (demo === undefined) throw new Error('no demo flow');
      const teams = { ...TEAM_OF, [demo]: 'ops' as const };
      expect(() => shownTemplateIds(dir, teams)).toThrow(
        new RegExp(`demo flows that are never shown: ${demo}`),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-395: a template id outside the thumbnail address alphabet stops the build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-templates-'));
    try {
      for (const id of [...Object.keys(TEAM_OF), ...NOT_SHOWN]) mkdirSync(join(dir, id));
      mkdirSync(join(dir, 'Bad Id'));
      expect(() => shownTemplateIds(dir)).toThrow(/outside \[a-z0-9_-\]: Bad Id/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('dev thumbnail route', () => {
    // A templates folder where every shown template has a thumbnail that names it.
    function devRoute(dir: string): (url: string) => { body?: string; type?: string } {
      for (const id of [...Object.keys(TEAM_OF), ...NOT_SHOWN]) {
        mkdirSync(join(dir, id));
        writeFileSync(join(dir, id, 'thumbnail.svg'), `<svg>${id}</svg>`);
      }
      const route = thumbnailRoute(dir, new Set(shownTemplateIds(dir)));
      return (url) => {
        const out: { body?: string; type?: string } = {};
        const res = {
          setHeader: (name: string, value: string) => {
            if (name === 'content-type') out.type = value;
          },
          end: (body: string) => (out.body = body),
        };
        route({ url }, res, () => undefined);
        return out;
      };
    }

    it('REQ-395: the dev server serves an edited thumbnail without a restart', () => {
      const dir = mkdtempSync(join(tmpdir(), 'relay-templates-'));
      try {
        const get = devRoute(dir);
        expect(get('/templates/invoice_approval.svg').body).toBe('<svg>invoice_approval</svg>');
        writeFileSync(join(dir, 'invoice_approval', 'thumbnail.svg'), '<svg>edited</svg>');
        expect(get('/templates/invoice_approval.svg').body).toBe('<svg>edited</svg>');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('REQ-395: the dev server serves a thumbnail asked for with a query string', () => {
      const dir = mkdtempSync(join(tmpdir(), 'relay-templates-'));
      try {
        const get = devRoute(dir);
        expect(get('/templates/invoice_approval.svg?v=2')).toEqual({
          body: '<svg>invoice_approval</svg>',
          type: 'image/svg+xml',
        });
        expect(get('/templates/wf_runaway.svg?v=2').body).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

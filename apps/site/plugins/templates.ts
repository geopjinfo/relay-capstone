import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

/*
 * The template showcase (REQ-395). The cards are recorded into index.html from the manifests
 * (`pnpm --filter @relay/site templates:record`, checked by a test), so the page reads fully
 * with JavaScript off; this plugin ships each shown template's thumbnail beside the page.
 */

/** Where the checked-in templates live; a function, so a browser-like test can import this file. */
export const templatesDir = (): string =>
  fileURLToPath(new URL('../../../templates', import.meta.url));

export const TEAMS = ['finance', 'support', 'ops', 'it'] as const;
export type Team = (typeof TEAMS)[number];
export const TEAM_LABEL: Readonly<Record<Team, string>> = {
  finance: 'Finance',
  support: 'Support',
  ops: 'Ops',
  it: 'IT',
};

/** Which team each template is for. A new template fails the build until it is placed here. */
export const TEAM_OF: Readonly<Record<string, Team>> = {
  invoice_approval: 'finance',
  wf_expense_approval: 'finance',
  discount_approval: 'finance',
  refund_risk_check: 'finance',
  wf_refund_once: 'finance',
  stripe_dispute_review: 'finance',
  order_fraud_hold: 'finance',
  wf_support_triage: 'support',
  wf_triage_guarded: 'support',
  zendesk_ticket_triage: 'support',
  support_agent_guardrails: 'support',
  damaged_item_replacement: 'support',
  wait_for_photo: 'support',
  content_moderation: 'support',
  research_agent: 'support',
  incident_alert_triage: 'ops',
  wf_incident_rollback: 'ops',
  deploy_approval: 'ops',
  scheduled_health_check: 'ops',
  github_issue_triage: 'ops',
  lead_qualification: 'ops',
  signup_enrichment: 'ops',
  new_hire_onboarding: 'it',
  onboarding_with_subworkflows: 'it',
  provision_accounts: 'it',
  order_equipment: 'it',
};

/** Demo workflows, built to show the step cap and a crash mid-run, not to be adopted. */
export const NOT_SHOWN: ReadonlySet<string> = new Set(['wf_runaway', 'wf_slow_fulfillment']);

/** The templates the showcase shows, checked against the team table both ways. */
export function shownTemplateIds(dir: string = templatesDir()): string[] {
  const ids = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  const unplaced = ids.filter((id) => !NOT_SHOWN.has(id) && TEAM_OF[id] === undefined);
  if (unplaced.length > 0) {
    throw new Error(`templates with no team in the site's showcase: ${unplaced.join(', ')}`);
  }
  const stale = Object.keys(TEAM_OF).filter((id) => !ids.includes(id));
  if (stale.length > 0)
    throw new Error(`showcase teams name missing templates: ${stale.join(', ')}`);
  return ids.filter((id) => !NOT_SHOWN.has(id)).sort();
}

export function templateShowcase(dir: string = templatesDir()): Plugin {
  const thumbnails = new Map(
    shownTemplateIds(dir).map((id) => [id, readFileSync(join(dir, id, 'thumbnail.svg'), 'utf8')]),
  );
  return {
    name: 'relay-template-showcase',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const id = /^\/templates\/([a-z0-9_-]+)\.svg$/.exec(req.url ?? '')?.[1];
        const svg = id === undefined ? undefined : thumbnails.get(id);
        if (svg === undefined) {
          next();
          return;
        }
        res.setHeader('content-type', 'image/svg+xml');
        res.end(svg);
      });
    },
    generateBundle() {
      for (const [id, svg] of thumbnails) {
        this.emitFile({ type: 'asset', fileName: `templates/${id}.svg`, source: svg });
      }
    },
  };
}

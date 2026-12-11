import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { narrate, TemplateManifest, type NarratedStep } from '@relay/contract';
import {
  shownTemplateIds,
  TEAM_LABEL,
  TEAM_OF,
  TEAMS,
  templatesDir,
  type Team,
} from './templates.js';

/*
 * The showcase's cards (REQ-395), written into index.html by `templates:record` and compared
 * by a test, so a template change that isn't recorded fails CI instead of going stale.
 */

export interface TemplateCard {
  readonly id: string;
  readonly team: Team;
  readonly html: string;
}

const escape = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function stepsHtml(steps: readonly NarratedStep[]): string {
  const items = steps.map((s) => {
    const branches = (s.branches ?? [])
      .map((b) => `<li>${escape(b.label)}:${stepsHtml(b.steps)}</li>`)
      .join('');
    return `<li>${escape(s.text)}${branches === '' ? '' : `<ul>${branches}</ul>`}</li>`;
  });
  return `<ol>${items.join('')}</ol>`;
}

/** Every shown template's card, showcase ones first in rank order, then by name. */
export function templateCards(dir: string = templatesDir()): TemplateCard[] {
  const shown = shownTemplateIds(dir)
    .map((id) => {
      const manifest = TemplateManifest.parse(
        JSON.parse(readFileSync(join(dir, id, 'manifest.json'), 'utf8')),
      );
      const team = TEAM_OF[id];
      if (team === undefined) throw new Error(`template ${id} has no team`);
      return { id, manifest, team };
    })
    .toSorted(
      (a, b) =>
        (a.manifest.showcase?.rank ?? 99) - (b.manifest.showcase?.rank ?? 99) ||
        a.manifest.definition.name.localeCompare(b.manifest.definition.name),
    );

  return shown.map(({ id, manifest, team }) => cardOf(id, team, manifest));
}

/** One card's markup; every manifest string is escaped. */
export function cardOf(id: string, team: Team, manifest: TemplateManifest): TemplateCard {
  const { definition } = manifest;
  const story = narrate(definition);
  const blurb = manifest.showcase?.story ?? manifest.why ?? definition.description ?? '';
  const html = [
    `<li class="template-card" data-team="${team}">`,
    `<img src="/templates/${escape(id)}.svg" alt="" width="336" height="268" loading="lazy" />`,
    `<p class="template-team">${TEAM_LABEL[team]}</p>`,
    `<h3>${escape(definition.name)}</h3>`,
    blurb === '' ? '' : `<p>${escape(blurb)}</p>`,
    `<details><summary>How it runs</summary><p>${escape(story.start)}</p>${stepsHtml(story.steps)}</details>`,
    `</li>`,
  ].join('');
  return { id, team, html };
}

const START = '<!-- template-showcase:start -->';
const END = '<!-- template-showcase:end -->';

/** The page with the cards and the team filter put between its two markers. */
export function withTemplates(html: string, cards: readonly TemplateCard[]): string {
  const from = html.indexOf(START);
  const to = html.indexOf(END);
  if (from < 0 || to < from) throw new Error('index.html has no template-showcase markers');
  const count = (team: Team | null): number =>
    team === null ? cards.length : cards.filter((c) => c.team === team).length;
  // Hidden until the script wires them: without JavaScript every card shows, with no dead control or empty line.
  const filter = [
    '<div class="template-filter" role="group" aria-label="Show templates for" hidden>',
    `<button type="button" aria-pressed="true" data-team="">All (${String(count(null))})</button>`,
    ...TEAMS.map(
      (t) =>
        `<button type="button" aria-pressed="false" data-team="${t}">${TEAM_LABEL[t]} (${String(count(t))})</button>`,
    ),
    '</div>',
    '<p class="template-status" aria-live="polite" hidden></p>',
  ].join('');
  const body = `${filter}<ul class="template-grid">${cards.map((c) => c.html).join('')}</ul>`;
  return `${html.slice(0, from + START.length)}${body}${html.slice(to)}`;
}

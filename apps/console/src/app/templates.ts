import type { TemplateSummary } from '@relay/contract';

/** The parts of `GET /catalog` the gallery reads. */
export interface CatalogTypes {
  readonly triggers: readonly { readonly type: string }[];
  readonly nodes: readonly { readonly type: string }[];
}

/** The gallery's categories (REQ-342), by how a template's workflow starts, in this order. */
export const TEMPLATE_CATEGORIES: readonly { trigger: string; title: string }[] = [
  { trigger: 'webhook', title: 'Start from a webhook' },
  { trigger: 'manual', title: 'Start by hand' },
  { trigger: 'schedule', title: 'Run on a schedule' },
];
const OTHER = 'Other ways to start';

export interface TemplateFilter {
  /** Text in the name or description, case ignored; blank matches all. */
  readonly q: string;
  /** A trigger type, or '' for all. */
  readonly trigger: string;
  /** A step type the template must use, or '' for all. */
  readonly uses: string;
}

export const NO_FILTER: TemplateFilter = { q: '', trigger: '', uses: '' };

export function matchesFilter(t: TemplateSummary, f: TemplateFilter): boolean {
  if (f.trigger !== '' && t.trigger_type !== f.trigger) return false;
  if (f.uses !== '' && !t.step_types.includes(f.uses)) return false;
  const needle = f.q.trim().toLowerCase();
  if (needle === '') return true;
  // A showcase card shows its story, so search reads it too.
  return [t.name, t.description ?? '', t.showcase?.story ?? ''].some((s) =>
    s.toLowerCase().includes(needle),
  );
}

/** The "Starts" filter's options: each trigger some template uses, known categories first. */
export function triggerOptions(
  list: readonly TemplateSummary[],
): { trigger: string; title: string }[] {
  const used = new Set(list.map((t) => t.trigger_type));
  const known = TEMPLATE_CATEGORIES.filter((c) => used.has(c.trigger));
  const other = [...used]
    .filter((type) => !TEMPLATE_CATEGORIES.some((c) => c.trigger === type))
    .sort()
    .map((type) => ({ trigger: type, title: `Starts on ${type}` }));
  return [...known, ...other];
}

/** Every step type any template uses, sorted, for the "Uses step" filter. */
export function stepTypesOf(list: readonly TemplateSummary[]): string[] {
  return [...new Set(list.flatMap((t) => t.step_types))].sort();
}

export interface TemplateGroup {
  readonly title: string;
  readonly templates: readonly TemplateSummary[];
  /** The showcase group, whose cards carry their story. */
  readonly showcase: boolean;
}

export const SHOWCASE_TITLE = 'Showcases';

/**
 * Showcases first, by rank (REQ-507), then the rest in category order, empty groups left out;
 * unknown triggers go last.
 */
export function groupTemplates(list: readonly TemplateSummary[]): TemplateGroup[] {
  const showcases = list
    .filter((t) => t.showcase !== null)
    .sort((a, b) => (a.showcase?.rank ?? 0) - (b.showcase?.rank ?? 0));
  const rest = list.filter((t) => t.showcase === null);
  const known = new Set(TEMPLATE_CATEGORIES.map((c) => c.trigger));
  const groups: TemplateGroup[] = [
    { title: SHOWCASE_TITLE, templates: showcases, showcase: true },
    ...TEMPLATE_CATEGORIES.map((c) => ({
      title: c.title,
      templates: rest.filter((t) => t.trigger_type === c.trigger),
      showcase: false,
    })),
    { title: OTHER, templates: rest.filter((t) => !known.has(t.trigger_type)), showcase: false },
  ];
  return groups.filter((g) => g.templates.length > 0);
}

/**
 * Why this deployment can't run a template, or null when it can: a trigger or step type its
 * catalog lacks (an extension step with RELAY_EXT_CATALOG off, say), or a flag it has off.
 */
export function unavailableReason(
  t: TemplateSummary,
  catalog: CatalogTypes,
  flagsOn: ReadonlySet<string> = new Set(),
): string | null {
  const triggers = new Set(catalog.triggers.map((x) => x.type));
  const nodes = new Set(catalog.nodes.map((x) => x.type));
  const missing = [
    ...(triggers.has(t.trigger_type) ? [] : [`the ${t.trigger_type} trigger`]),
    ...t.step_types.filter((type) => !nodes.has(type)).map((type) => `${type} steps`),
  ];
  const off = t.needs_flags.filter((name) => !flagsOn.has(name));
  if (missing.length === 0 && off.length === 0) return null;
  const parts = [
    ...(missing.length === 0
      ? []
      : [`Needs ${missing.join(', ')}, which this deployment doesn't have.`]),
    ...(off.length === 0 ? [] : [`Needs ${off.join(', ')} on.`]),
  ];
  return parts.join(' ');
}

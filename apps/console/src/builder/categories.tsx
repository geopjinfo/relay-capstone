import { createContext, type JSX, type ReactNode } from 'react';
import type { StepCategory } from '@relay/contract';
import {
  Box,
  Braces,
  Flag,
  GitBranch,
  Hourglass,
  ICON,
  Plug,
  Sparkles,
  UserCheck,
  Zap,
  type LucideIcon,
} from '../components/icons.js';

export interface CategoryInfo {
  readonly id: StepCategory;
  readonly label: string;
  readonly icon: LucideIcon;
  /** What the category does, for the legend. */
  readonly meaning: string;
  /** The hue pair's utilities, spelled out whole so Tailwind finds them. */
  readonly hue: string;
}

/*
 * In the contract's order (STEP_CATEGORIES), which the picker's filter and the legend follow.
 * The console imports the contract as types only, so the list is spelled out here.
 */
export const CATEGORIES: readonly CategoryInfo[] = [
  {
    id: 'trigger',
    label: 'Trigger',
    icon: Zap,
    meaning: 'Starts a run.',
    hue: 'text-cat-trigger-fg bg-cat-trigger-bg',
  },
  {
    id: 'ai',
    label: 'AI',
    icon: Sparkles,
    meaning: 'Asks a model and checks its answer.',
    hue: 'text-cat-ai-fg bg-cat-ai-bg',
  },
  {
    id: 'condition',
    label: 'Condition',
    icon: GitBranch,
    meaning: 'Picks the Yes or No path.',
    hue: 'text-cat-condition-fg bg-cat-condition-bg',
  },
  {
    id: 'approval',
    label: 'Approval',
    icon: UserCheck,
    meaning: 'Waits for a person to decide.',
    hue: 'text-cat-approval-fg bg-cat-approval-bg',
  },
  {
    id: 'app',
    label: 'App or API',
    icon: Plug,
    meaning: 'Calls another service.',
    hue: 'text-cat-app-fg bg-cat-app-bg',
  },
  {
    id: 'code',
    label: 'Code',
    icon: Braces,
    meaning: 'Shapes data with your own logic.',
    hue: 'text-cat-code-fg bg-cat-code-bg',
  },
  {
    id: 'wait',
    label: 'Wait',
    icon: Hourglass,
    meaning: 'Pauses the run for a while.',
    hue: 'text-cat-wait-fg bg-cat-wait-bg',
  },
  {
    id: 'end',
    label: 'End',
    icon: Flag,
    meaning: 'Where a path stops.',
    hue: 'text-cat-end-fg bg-cat-end-bg',
  },
];

const BY_ID = new Map<string, CategoryInfo>(CATEGORIES.map((c) => [c.id, c]));

/** A category's label, or Other for a type the overlay doesn't cover. */
export function categoryLabel(category: StepCategory | null): string {
  return (category === null ? undefined : BY_ID.get(category))?.label ?? 'Other';
}

export type CategoryLookup = (type: string) => StepCategory | null;

/** A step type's category in the builder, from the catalog. Null outside the builder. */
export const CategoryContext = createContext<CategoryLookup | null>(null);

/**
 * The category's icon on its hue tile, then its label. The hue never shows alone (REQ-510),
 * and Other stays neutral since it has no hue of its own.
 */
export function CategoryMark(props: {
  category: StepCategory | null;
  /** Leave the label out where the words already sit beside the mark. */
  iconOnly?: boolean;
}): JSX.Element {
  const info = props.category === null ? undefined : BY_ID.get(props.category);
  const Icon = info?.icon ?? Box;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-control px-1 text-xs ${info?.hue ?? 'text-fg-muted bg-subtle'}`}
      data-category={info?.id ?? 'other'}
    >
      <Icon {...ICON} />
      {props.iconOnly !== true && (info?.label ?? 'Other')}
    </span>
  );
}

/** The category's icon on a 28 px hue square, as the app preview leads a card or row (D-2356). */
export function CategoryTile(props: { category: StepCategory | null }): JSX.Element {
  const info = props.category === null ? undefined : BY_ID.get(props.category);
  const Icon = info?.icon ?? Box;
  return (
    <span
      aria-hidden="true"
      className={`grid size-7 shrink-0 place-items-center rounded-control ${info?.hue ?? 'text-fg-muted bg-subtle'}`}
    >
      <Icon {...ICON} size={16} />
    </span>
  );
}

/**
 * A builder card's head (D-2356): the hue tile, then the category's words in its own ink over
 * the step's name. The words keep the hue from standing alone (REQ-510); a type with no
 * category reads Other and carries no `data-category`, as its mark did.
 */
export function CardHead(props: {
  category: StepCategory | null;
  /** After the category: the type, or the id and type when the step has a name. */
  kicker: string | null;
  title: string;
  /** Ids read in mono; names don't. */
  mono: boolean;
  /** A vendor's mark, ahead of the kicker. */
  mark?: ReactNode;
}): JSX.Element {
  const info = props.category === null ? undefined : BY_ID.get(props.category);
  return (
    <span
      className="flex min-w-0 items-center gap-2.5"
      {...(info === undefined ? {} : { 'data-category': info.id })}
    >
      <CategoryTile category={props.category} />
      <span className="grid min-w-0">
        <span className="flex min-w-0 items-center gap-1 text-xs">
          <span className={`shrink-0 font-medium ${info?.hue.split(' ')[0] ?? 'text-fg-muted'}`}>
            {info?.label ?? 'Other'}
          </span>
          {props.mark}
          {props.kicker !== null && (
            <span className="truncate font-mono text-fg-muted">{props.kicker}</span>
          )}
        </span>
        <span
          className={`truncate text-sm font-medium ${props.mono ? 'font-mono' : ''}`}
          title={props.title}
        >
          {props.title}
        </span>
      </span>
    </span>
  );
}

/** Every category with its icon, label and meaning, in the Steps pane (REQ-317). */
export function CategoryLegend(): JSX.Element {
  return (
    <section aria-labelledby="category-legend-title" className="grid gap-2">
      <h2 id="category-legend-title" className="m-0 text-base">
        Step categories
      </h2>
      <ul className="m-0 grid list-none gap-1 p-0 text-sm sm:grid-cols-2">
        {CATEGORIES.map((c) => (
          <li key={c.id} className="flex items-center gap-2">
            <CategoryMark category={c.id} />
            <span className="text-fg-muted">{c.meaning}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

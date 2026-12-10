import type { JSX } from 'react';
import {
  Bell,
  Bot,
  Box,
  GitBranch,
  Globe,
  ICON,
  PackageCheck,
  Timer,
  UserCheck,
  type LucideIcon,
} from './icons.js';

/*
 * One icon per node type in the catalog (REQ-304). Types are told apart by icon and name,
 * never by a colour bar: ultraviolet is kept for selection and the trace, and status colour
 * means status only (ADR-0003).
 */
export const NODE_TYPE_ICONS: Readonly<Record<string, LucideIcon>> = {
  http_request: Globe,
  condition: GitBranch,
  delay: Timer,
  notify: Bell,
  ai: Bot,
  approval: UserCheck,
  order_action: PackageCheck,
};

/**
 * The node type's icon, then its name; the icon repeats the name, so it is hidden. `tile` sets
 * the icon on a small square, as the preview marks each timeline row (D-2352).
 */
export function NodeTypeIcon(props: { type: string; tile?: boolean }): JSX.Element {
  const Icon = NODE_TYPE_ICONS[props.type] ?? Box;
  if (props.tile !== true) {
    return (
      <span className="inline-flex items-center gap-1">
        <Icon {...ICON} />
        {props.type}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <span className="inline-grid size-6 shrink-0 place-items-center rounded-control bg-subtle text-fg-muted">
        <Icon {...ICON} />
      </span>
      <span className="text-xs text-fg-muted">{props.type}</span>
    </span>
  );
}

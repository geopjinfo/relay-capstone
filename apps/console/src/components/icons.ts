/*
 * Every icon the console draws, imported here and nowhere else (D-ICON, D-391), so the set is
 * reviewable in one place and each icon ships once. Lucide, drawn at stroke 1.5 (brand C).
 */
export {
  Check,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  Copy,
  Hand,
  Hourglass,
  LoaderCircle,
  Pencil,
  RotateCw,
  Send,
  type LucideIcon,
} from 'lucide-react';

/** Brand C icon size and stroke. */
export const ICON = { size: 14, strokeWidth: 1.5, 'aria-hidden': true } as const;

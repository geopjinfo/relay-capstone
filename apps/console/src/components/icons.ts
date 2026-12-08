/*
 * Every icon the console draws, imported here and nowhere else (D-391), so the set is
 * reviewable in one place and each icon ships once. Lucide, drawn at stroke 1.5 (brand C).
 */
export {
  ArrowDown,
  ArrowUp,
  Bell,
  Bot,
  Box,
  Braces,
  Check,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  Copy,
  Flag,
  GitBranch,
  Globe,
  GripVertical,
  Hand,
  Hourglass,
  LoaderCircle,
  PackageCheck,
  Pencil,
  Plug,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  Timer,
  UserCheck,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';

/** Brand C icon size and stroke. */
export const ICON = { size: 14, strokeWidth: 1.5, 'aria-hidden': true } as const;

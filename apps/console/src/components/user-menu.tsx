import { Menu } from '@base-ui/react/menu';
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type JSX } from 'react';
import {
  APPEARANCE,
  readPreference,
  savePreference,
  subscribePreferences,
} from '../app/settings.js';
import { buttonClass } from './button.js';
import {
  Check,
  ICON,
  LogOut,
  Monitor,
  Moon,
  Palette,
  Sun,
  UserRound,
  type LucideIcon,
} from './icons.js';

const ITEM =
  'flex cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-fg no-underline data-highlighted:bg-hover data-disabled:cursor-default data-disabled:text-fg-subtle';
const SEPARATOR = 'my-1 h-px bg-border';
const THEME_ICONS: Record<keyof typeof APPEARANCE.theme, LucideIcon> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};
const THEMES = Object.entries(APPEARANCE.theme).flatMap(([value, label]) =>
  value === 'system' || value === 'light' || value === 'dark'
    ? [{ value, label, Icon: THEME_ICONS[value] }]
    : [],
);

/** The theme on `<html>`, kept in step with Appearance, the shortcut and other tabs. */
function useTheme(): string {
  const [theme, setTheme] = useState(
    () => document.documentElement.dataset['theme'] ?? readPreference('theme'),
  );
  useEffect(
    () =>
      subscribePreferences((name) => {
        // Listeners hear a choice before it is stored, so read what went on `<html>`.
        if (name === 'theme') setTheme(document.documentElement.dataset['theme'] ?? 'system');
      }),
    [],
  );
  return theme;
}

/** Up to two initials from a display name or email, for the avatar. */
export function initials(name: string): string {
  const words = name
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter((w) => w !== '');
  return words
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('');
}

/**
 * The signed-in person's mark, as in the app preview (D-2287): mono initials on the accent.
 * The button already says the name, so the square is hidden from screen readers.
 */
export function Avatar(props: { name: string; size?: 'md' | 'lg' }): JSX.Element {
  const size = props.size === 'lg' ? 'size-8 text-xs' : 'size-6 text-[11px]';
  return (
    <span
      data-avatar=""
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-control bg-accent font-mono font-semibold text-on-primary ${size}`}
    >
      {initials(props.name)}
    </span>
  );
}

/**
 * Who is signed in and their own controls, like the app preview's account menu (D-2365): their
 * name over email and role, the theme to pick on the spot, Account, every Appearance setting,
 * and Sign out at the end, each with an icon.
 */
export function UserMenu(props: {
  name: string;
  /** The line under the name: email and workspace role. */
  detail?: string | undefined;
  signingOut: boolean;
  onSignOut: () => void;
}): JSX.Element {
  const theme = useTheme();
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        className={buttonClass('secondary', 'max-w-60 break-all text-left max-sm:max-w-28')}
      >
        <Avatar name={props.name} />
        {/* On a phone a long name ends in "…"; the button's name stays whole. */}
        <span className="min-w-0 max-sm:truncate">{props.name}</span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-20">
          <Menu.Popup className="w-64 max-w-[calc(100vw-2rem)] rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover">
            <div data-account-head="" className="flex items-center gap-2.5 px-2 py-2">
              <Avatar name={props.name} size="lg" />
              <span className="grid min-w-0">
                <b className="truncate font-semibold">{props.name}</b>
                {props.detail !== undefined && (
                  <span className="truncate text-xs text-fg-muted">{props.detail}</span>
                )}
              </span>
            </div>
            <Menu.Separator className={SEPARATOR} />
            <Menu.Group>
              <Menu.GroupLabel className="px-2 pt-1 pb-0.5 label-caps text-fg-subtle">
                Theme
              </Menu.GroupLabel>
              <Menu.RadioGroup
                value={theme}
                onValueChange={(value: unknown) => {
                  if (typeof value === 'string') savePreference('theme', value);
                }}
              >
                {THEMES.map(({ value, label, Icon }) => (
                  <Menu.RadioItem key={value} value={value} closeOnClick={false} className={ITEM}>
                    <Icon {...ICON} size={16} />
                    <span className="flex-1">{label}</span>
                    <Menu.RadioItemIndicator className="text-accent">
                      <Check {...ICON} size={16} />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator className={SEPARATOR} />
            <Menu.LinkItem
              className={ITEM}
              render={<Link to="/settings/$page" params={{ page: 'account' }} />}
              closeOnClick
            >
              <UserRound {...ICON} size={16} />
              Account
            </Menu.LinkItem>
            <Menu.LinkItem
              className={ITEM}
              render={<Link to="/settings/$page" params={{ page: 'appearance' }} />}
              closeOnClick
            >
              <Palette {...ICON} size={16} />
              Appearance
            </Menu.LinkItem>
            <Menu.Separator className={SEPARATOR} />
            <Menu.Item className={ITEM} disabled={props.signingOut} onClick={props.onSignOut}>
              <LogOut {...ICON} size={16} />
              Sign out
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

import { Menu } from '@base-ui/react/menu';
import { Link } from '@tanstack/react-router';
import type { JSX } from 'react';
import { buttonClass } from './button.js';

const ITEM =
  'block cursor-pointer rounded-control px-2 py-1 text-fg no-underline data-highlighted:bg-hover';

export function UserMenu(props: {
  name: string;
  signingOut: boolean;
  onSignOut: () => void;
}): JSX.Element {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        className={buttonClass('secondary', 'max-w-60 break-all text-left max-sm:max-w-28')}
      >
        {/* On a phone a long name ends in "…"; the button's name stays whole. */}
        <span className="min-w-0 max-sm:truncate">{props.name}</span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-20">
          <Menu.Popup className="max-w-[calc(100vw-2rem)] rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover">
            <Menu.LinkItem
              className={ITEM}
              render={<Link to="/settings/$page" params={{ page: 'account' }} />}
              closeOnClick
            >
              Account
            </Menu.LinkItem>
            <Menu.LinkItem
              className={ITEM}
              render={<Link to="/settings/$page" params={{ page: 'appearance' }} />}
              closeOnClick
            >
              Appearance
            </Menu.LinkItem>
            <Menu.Item className={ITEM} disabled={props.signingOut} onClick={props.onSignOut}>
              Sign out
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

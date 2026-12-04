import { Menu } from '@base-ui/react/menu';
import { Link } from '@tanstack/react-router';
import type { JSX } from 'react';
import { SETTINGS_PAGES, isSettingsPage } from '../app/settings.js';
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
      <Menu.Trigger className={buttonClass('secondary', 'max-w-60 break-all text-left')}>
        {props.name}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-20">
          <Menu.Popup className="max-w-[calc(100vw-2rem)] rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover">
            {Object.keys(SETTINGS_PAGES)
              .filter(isSettingsPage)
              .map((page) => (
                <Menu.LinkItem
                  key={page}
                  className={ITEM}
                  render={<Link to="/settings/$page" params={{ page }} />}
                  closeOnClick
                >
                  {SETTINGS_PAGES[page]}
                </Menu.LinkItem>
              ))}
            <Menu.Item className={ITEM} disabled={props.signingOut} onClick={props.onSignOut}>
              Sign out
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

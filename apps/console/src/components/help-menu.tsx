import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import { useRef, useState, type JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { openShortcutHelp } from '../app/shortcut-help.js';
import { GLOSSARY } from '../copy/copy.js';
import { showGettingStarted } from '../getting-started/checklist.js';
import { useAnnounce } from '../app/announcer.js';
import { showHintsAgain } from '../help/hints.js';
import { buttonClass } from './button.js';
import { ConceptText } from './concept-help.js';
import { CircleQuestionMark, ICON } from './icons.js';

const ITEM =
  'block cursor-pointer rounded-control px-2 py-1 text-fg no-underline data-highlighted:bg-hover';
const README = 'https://github.com/geopjinfo/relay-capstone/blob/main/README.md';

/**
 * The top bar's Help menu (REQ-364): every glossary term on one page, the keyboard shortcuts,
 * the API reference and the README. Loaded after the first paint, like the user menu.
 */
export function HelpMenu(): JSX.Element {
  const [glossary, setGlossary] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const announce = useAnnounce();
  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger ref={trigger} className={buttonClass('secondary', 'gap-1.5')}>
          <CircleQuestionMark {...ICON} size={16} />
          {/* The word goes to screen readers only on a phone, so the header stays one row. */}
          <span className="max-sm:sr-only">Help</span>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="end" sideOffset={4} className="z-20">
            <Menu.Popup className="max-w-[calc(100vw-2rem)] rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover">
              <Menu.Item
                className={ITEM}
                onClick={() => {
                  setGlossary(true);
                }}
              >
                Glossary
              </Menu.Item>
              <Menu.Item
                className={ITEM}
                onClick={() => {
                  openShortcutHelp(trigger.current);
                }}
              >
                Keyboard shortcuts
              </Menu.Item>
              {/* Shows the list again, even after Hide, on the overview where it lives (REQ-365). */}
              <Menu.LinkItem
                className={ITEM}
                href={hrefFor({ name: 'overview' })}
                onClick={showGettingStarted}
              >
                Getting started
              </Menu.LinkItem>
              <Menu.Item
                className={ITEM}
                onClick={() => {
                  showHintsAgain();
                  announce('hints', 'Tips will show again on each page.');
                }}
              >
                Show tips again
              </Menu.Item>
              <Menu.LinkItem className={ITEM} href="/docs" target="_blank" rel="noreferrer">
                API reference
                <span className="visually-hidden"> (opens in a new tab)</span>
              </Menu.LinkItem>
              <Menu.LinkItem className={ITEM} href={README} target="_blank" rel="noreferrer">
                How Relay works (README)
                <span className="visually-hidden"> (opens in a new tab)</span>
              </Menu.LinkItem>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      <Dialog.Root open={glossary} onOpenChange={setGlossary}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 scrim" />
          <Dialog.Popup
            finalFocus={trigger}
            className="fixed top-[10vh] left-1/2 grid max-h-[80vh] w-[40rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 gap-3 overflow-y-auto rounded-dialog border border-border-strong bg-surface p-4 text-fg"
          >
            <Dialog.Title className="m-0 text-base">Glossary</Dialog.Title>
            <Dialog.Description className="m-0 text-sm text-fg-muted">
              The words the console uses, each with an example.
            </Dialog.Description>
            <dl className="m-0 grid gap-3 text-sm">
              {GLOSSARY.map((entry) => (
                <div key={entry.term}>
                  <dt className="font-semibold">{entry.term}</dt>
                  <dd className="m-0">
                    <ConceptText entry={entry} />
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex justify-end">
              <Dialog.Close className={buttonClass('secondary')}>Close</Dialog.Close>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

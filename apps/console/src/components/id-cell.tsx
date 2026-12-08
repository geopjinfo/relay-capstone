import { Tooltip } from '@base-ui/react/tooltip';
import type { JSX } from 'react';
import { CopyButton } from './copy-button.js';

const KEEP_HEAD = 8;
const KEEP_TAIL = 6;

/**
 * An id shortened in the middle, keeping the prefix and the end people compare by
 * ("run_01HX…3F9A2C"); ids up to 16 characters show whole.
 */
export function middleTruncate(id: string): string {
  return id.length <= KEEP_HEAD + KEEP_TAIL + 2
    ? id
    : `${id.slice(0, KEEP_HEAD)}…${id.slice(-KEEP_TAIL)}`;
}

const POPUP =
  'rounded-control bg-primary px-2 py-1 font-mono text-xs text-on-primary shadow-popover';

/**
 * An id in mono (REQ-242): shortened in the middle on screen, whole for screen readers, in a
 * tooltip on hover or focus, and in the link's accessible name, with a copy button beside it.
 */
export function IdCell(props: {
  id: string;
  href?: string;
  /** The copy button's name; a hash gets a short one so a screen reader doesn't read 64 digits. */
  copyLabel?: string;
}): JSX.Element {
  const { id, href } = props;
  const short = middleTruncate(id);
  const text = (
    <>
      <span aria-hidden={short !== id ? true : undefined}>{short}</span>
      {short !== id && <span className="visually-hidden">{id}</span>}
    </>
  );
  const trigger =
    href === undefined ? (
      // Focusable, so a keyboard user can open the tooltip too.
      <span className="font-mono" tabIndex={0}>
        {text}
      </span>
    ) : (
      <a className="font-mono" href={href}>
        {text}
      </a>
    );
  return (
    <span className="inline-flex items-center gap-1">
      {short === id ? (
        trigger
      ) : (
        <Tooltip.Root>
          <Tooltip.Trigger render={trigger} />
          <Tooltip.Portal>
            <Tooltip.Positioner sideOffset={4}>
              <Tooltip.Popup className={POPUP}>{id}</Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        </Tooltip.Root>
      )}
      <CopyButton value={id} label={props.copyLabel ?? `Copy ${id}`} />
    </span>
  );
}

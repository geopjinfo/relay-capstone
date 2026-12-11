import { Fragment, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { RelayProfile } from '@relay/contract';
import { animate } from '../motion/animate.js';
import { openPalette } from '../app/shortcut-help.js';
import { Badge } from './badge.js';
import { ICON, Search, type LucideIcon } from './icons.js';
import { TraceMark } from './trace-mark.js';
import { ShellSlotContext } from './shell-slot.js';

export interface NavItem {
  label: string;
  href: string;
  current: boolean;
  icon: LucideIcon;
  /** The group label the item sits under; the everyday sections have none. */
  group?: string;
  /** The feature is off here: the item still shows, marked, and its page says how to turn it on. */
  off?: boolean;
}

/**
 * The profile the api runs under, as a small mono label (brand C section labels). Production
 * takes the danger colours, so a real deployment never looks like a test one (#662).
 */
export function EnvironmentBadge(props: { profile: RelayProfile }): JSX.Element {
  const production = props.profile === 'production';
  return (
    <Badge
      size="none"
      tone={production ? 'danger' : 'none'}
      className={
        production
          ? 'bg-danger-subtle px-1.5 label-caps'
          : 'border-border-strong px-1.5 text-fg-muted label-caps'
      }
      data-profile={props.profile}
    >
      <span className="visually-hidden">Environment: </span>
      {props.profile}
    </Badge>
  );
}

/** The top bar's search box: opens the command palette, as Ctrl+K does (D-2282). */
function SearchBox(): JSX.Element {
  return (
    <button
      type="button"
      data-search-box=""
      onClick={(event) => {
        openPalette(event.currentTarget);
      }}
      className="hidden h-8 w-72 cursor-pointer items-center gap-2 rounded-control border border-border bg-bg px-2.5 text-left text-sm text-fg-subtle hover:border-border-strong lg:flex"
    >
      <Search {...ICON} size={16} className="shrink-0" />
      <span className="flex-1">Search or jump to…</span>
      <kbd className="rounded-control border border-b-2 border-border bg-subtle px-1 font-mono text-[11px] text-fg-muted">
        Ctrl K
      </kbd>
    </button>
  );
}

/**
 * The console frame (REQ-241), laid out like the app preview from md up (D-2282): a full-height
 * sidebar with the product row and the main navigation, and beside it a top bar with the page's
 * title, a search box for the command palette, the environment and who is signed in, over the
 * page in a width-capped main region. A phone keeps one top bar over a scrolling nav strip.
 *
 * Nothing here is sticky or fixed (D-156, D-390): the bars scroll with the page, so a focused
 * control can never sit underneath one (WCAG 2.4.11).
 */
export function AppShell(props: {
  nav: readonly NavItem[];
  /** The environment badge, when known. */
  environment?: ReactNode;
  user: ReactNode;
  /** The page's name for the top bar; absent on a token tab, which keeps v1's bar. */
  title?: string | undefined;
  /** A full-bleed page (the builder): no nav column from md up and no width cap (D-1984). */
  focus?: boolean;
  children: ReactNode;
}): JSX.Element {
  const focus = props.focus === true;
  const main = useRef<HTMLElement>(null);
  const nav = useRef<HTMLElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useSlidingMark(nav, props.nav.find((item) => item.current)?.href ?? null);
  const brand = (
    <>
      <TraceMark plot />
      <span className="max-sm:sr-only">relay</span>
      <span
        aria-hidden="true"
        className="ml-0.5 inline-block h-3.5 w-[7px] bg-accent max-sm:hidden"
      />
    </>
  );
  return (
    <div
      className={`flex min-h-screen flex-col bg-bg text-fg md:grid ${focus ? 'md:grid-cols-1' : 'md:grid-cols-[14.5rem_minmax(0,1fr)]'}`}
    >
      {/* An href of #main would be read as a console route, so the link moves focus itself. */}
      <a
        href="#main"
        className="absolute top-2 left-2 z-10 -translate-y-16 bg-primary px-3 py-1 text-on-primary no-underline focus:translate-y-0"
        onClick={(event) => {
          // A new-tab or modified click is left to the browser.
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          main.current?.focus();
        }}
      >
        Skip to main content
      </a>
      {/* A phone shows this column's nav as a strip under the top bar (order-2); md up, a sidebar. */}
      <div
        className={`order-2 contents md:order-none md:flex md:min-h-screen md:flex-col md:border-r md:border-border md:bg-surface ${focus ? 'md:hidden' : ''}`}
      >
        <p
          aria-hidden="true"
          className="m-0 hidden h-14 shrink-0 items-center gap-1.5 border-b border-border px-4 font-mono text-base font-medium lowercase md:flex"
        >
          {brand}
        </p>
        {/* One scrolling strip on a phone; below 24rem (320 px, 400% zoom) it wraps, as reflow (WCAG 1.4.10) asks. */}
        <nav
          ref={nav}
          aria-label="Main"
          className="order-2 flex flex-nowrap gap-1 overflow-x-auto border-b border-border bg-surface px-2 py-2 max-[24rem]:flex-wrap max-[24rem]:overflow-x-visible md:flex-col md:items-stretch md:gap-px md:overflow-x-visible md:border-b-0 md:p-2"
        >
          {props.nav.map((item, i) => {
            const Icon = item.icon;
            const opensGroup = item.group !== undefined && item.group !== props.nav[i - 1]?.group;
            return (
              <Fragment key={item.href}>
                {/* A label only where the nav is a column; the one-row phone strip has no room. */}
                {opensGroup && (
                  <p
                    data-nav-group
                    className="m-0 hidden px-2 pt-3.5 pb-1 label-caps text-fg-subtle md:block"
                  >
                    {item.group}
                  </p>
                )}
                <a
                  href={item.href}
                  aria-current={item.current ? 'page' : undefined}
                  className="flex min-h-8 shrink-0 items-center gap-2.5 rounded-control max-sm:px-1.5 whitespace-nowrap md:whitespace-normal border-b-2 border-transparent md:border-b-0 md:border-l-2 px-2 font-medium text-fg-muted no-underline hover:bg-subtle hover:text-fg aria-[current=page]:bg-subtle aria-[current=page]:text-fg forced-colors:aria-[current=page]:border-[CanvasText] relative"
                >
                  {/* Words only on a phone, so the four everyday sections fit the strip without scrolling. */}
                  <Icon {...ICON} size={16} className="shrink-0 max-sm:hidden" />
                  {item.label}
                  {item.off === true && (
                    <>
                      {/* A real space between, so every reader names it "Templates, Off". */}
                      <span className="sr-only">,</span>{' '}
                      <span className="ml-auto rounded-control border border-border px-1 label-caps font-normal text-fg-muted max-md:ml-1">
                        Off
                      </span>
                    </>
                  )}
                  {item.current && (
                    <span
                      data-nav-mark=""
                      aria-hidden="true"
                      className="absolute origin-top-left bg-accent forced-colors:hidden max-md:inset-x-0 max-md:-bottom-0.5 max-md:h-0.5 md:inset-y-1.5 md:-left-2.5 md:w-0.5"
                    />
                  )}
                </a>
              </Fragment>
            );
          })}
        </nav>
      </div>
      <div className="order-1 contents md:order-none md:flex md:min-w-0 md:flex-col">
        <header className="order-1 flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-surface px-4 py-2 max-sm:gap-x-2 md:min-h-14 md:px-6">
          <span
            // A phone's builder bar keeps the title row first, in reading order, over the account row.
            className={`inline-flex items-center gap-1.5 font-mono text-sm font-medium lowercase ${focus ? 'max-md:hidden' : 'md:hidden'}`}
          >
            {brand}
          </span>
          {/* A full-bleed page puts its own title row here, so it keeps one bar (D-2364). */}
          {focus && (
            <div
              ref={setSlot}
              data-shell-slot=""
              className="flex min-w-0 flex-1 empty:hidden max-md:basis-full"
            />
          )}
          {props.title !== undefined && !focus && (
            <span data-page-title="" className="hidden text-sm font-semibold md:inline">
              {props.title}
            </span>
          )}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 max-sm:gap-x-2">
            {props.title !== undefined && <SearchBox />}
            {props.environment}
            {props.user}
          </div>
        </header>
        {/* Capped but left-aligned, so a wide screen's spare room sits at the far edge, not between the nav and the page (#662). */}
        <main
          id="main"
          ref={main}
          tabIndex={-1}
          className={`relative order-3 w-full min-w-0 flex-1 px-4 py-4 wrap-anywhere md:px-7 md:py-6 ${focus ? '' : 'max-w-[90rem]'}`}
        >
          <ShellSlotContext value={focus ? slot : null}>{props.children}</ShellSlotContext>
        </main>
      </div>
    </div>
  );
}

/** Where the mark sat, relative to the nav, so a page scroll between two moves doesn't count. */
interface MarkBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function markBox(nav: HTMLElement): MarkBox | null {
  const mark = nav.querySelector('[data-nav-mark]');
  if (mark === null) return null;
  const outer = nav.getBoundingClientRect();
  const box = mark.getBoundingClientRect();
  return { x: box.left - outer.left, y: box.top - outer.top, width: box.width, height: box.height };
}

/**
 * The current section's mark slides from the section left behind (ADR-0013): the new mark
 * starts where the old one was, by transform alone, and settles at `--dur-base`. The first paint
 * and cut motion (REQ-348) just show it in place.
 */
function useSlidingMark(
  nav: { readonly current: HTMLElement | null },
  current: string | null,
): void {
  const last = useRef<MarkBox | null>(null);
  useLayoutEffect(() => {
    const root = nav.current;
    if (root === null) return;
    const before = last.current;
    const after = markBox(root);
    last.current = after;
    const mark = root.querySelector('[data-nav-mark]');
    if (before === null || after === null || mark === null) return;
    const dx = before.x - after.x;
    const dy = before.y - after.y;
    if (dx === 0 && dy === 0) return;
    const sx = after.width === 0 ? 1 : before.width / after.width;
    const sy = after.height === 0 ? 1 : before.height / after.height;
    const motion = animate(
      mark,
      {
        transform: [
          `translate(${String(dx)}px, ${String(dy)}px) scale(${String(sx)}, ${String(sy)})`,
          'none',
        ],
      },
      { speed: 'base' },
    );
    return () => {
      motion.stop();
    };
  }, [nav, current]);
}

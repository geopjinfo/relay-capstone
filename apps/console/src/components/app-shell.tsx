import { Fragment, useRef, type JSX, type ReactNode } from 'react';
import type { RelayProfile } from '@relay/contract';
import { ICON, type LucideIcon } from './icons.js';
import { TraceMark } from './trace-mark.js';

export interface NavItem {
  label: string;
  href: string;
  current: boolean;
  icon: LucideIcon;
  /** The group label the item sits under; the everyday sections have none. */
  group?: string;
}

/**
 * The profile the api runs under, as a small mono label (brand C section labels). Production
 * takes the danger colours, so a real deployment never looks like a test one (#662).
 */
export function EnvironmentBadge(props: { profile: RelayProfile }): JSX.Element {
  const tone =
    props.profile === 'production'
      ? 'border-danger-solid bg-danger-subtle text-danger-text'
      : 'border-border-strong text-fg-muted';
  return (
    <span
      className={`rounded-control border px-1.5 label-caps ${tone}`}
      data-profile={props.profile}
    >
      <span className="visually-hidden">Environment: </span>
      {props.profile}
    </span>
  );
}

/**
 * The console frame (REQ-241): a skip link, a top bar with the product, the environment and
 * who is signed in, the main navigation, and the page in a width-capped main region.
 *
 * Nothing here is sticky or fixed (D-156, D-390): the bars scroll with the page, so a focused
 * control can never sit underneath one (WCAG 2.4.11).
 */
export function AppShell(props: {
  nav: readonly NavItem[];
  /** The environment badge, when known. */
  environment?: ReactNode;
  user: ReactNode;
  /** A full-bleed page (the builder): no nav column from md up and no width cap (D-1984). */
  focus?: boolean;
  children: ReactNode;
}): JSX.Element {
  const focus = props.focus === true;
  const main = useRef<HTMLElement>(null);
  return (
    <div className="flex min-h-screen flex-col bg-bg text-fg">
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
      <header className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-surface px-4 py-2 max-sm:gap-x-2">
        <span className="inline-flex items-center gap-1.5 font-mono text-sm font-medium lowercase">
          <TraceMark plot />
          <span className="max-sm:sr-only">relay</span>
        </span>
        {props.environment}
        <div className="ml-auto flex items-center gap-3 max-sm:gap-2">{props.user}</div>
      </header>
      <div className="flex flex-1 flex-col md:flex-row">
        {/* One scrolling strip on a phone; below 24rem (320 px, 400% zoom) it wraps, as reflow (WCAG 1.4.10) asks. */}
        <nav
          aria-label="Main"
          className={`flex flex-nowrap gap-1 overflow-x-auto border-b border-border bg-surface px-2 py-2 max-[24rem]:flex-wrap max-[24rem]:overflow-x-visible md:w-52 md:shrink-0 md:flex-col md:items-stretch md:gap-px md:overflow-x-visible md:border-r md:border-b-0 ${focus ? 'md:hidden' : ''}`}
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
                    className="m-0 hidden px-2 pt-3 pb-1 label-caps text-fg-muted md:block"
                  >
                    {item.group}
                  </p>
                )}
                <a
                  href={item.href}
                  aria-current={item.current ? 'page' : undefined}
                  className="flex min-h-8 shrink-0 items-center gap-2.5 rounded-control max-sm:px-1.5 whitespace-nowrap md:whitespace-normal border-b-2 border-transparent md:border-b-0 md:border-l-2 px-2 font-medium text-fg-muted no-underline hover:bg-hover hover:text-fg aria-[current=page]:border-primary aria-[current=page]:bg-subtle aria-[current=page]:text-fg"
                >
                  {/* Words only on a phone, so the four everyday sections fit the strip without scrolling. */}
                  <Icon {...ICON} size={16} className="shrink-0 max-sm:hidden" />
                  {item.label}
                </a>
              </Fragment>
            );
          })}
        </nav>
        {/* Capped but left-aligned, so a wide screen's spare room sits at the far edge, not between the nav and the page (#662). */}
        <main
          id="main"
          ref={main}
          tabIndex={-1}
          className={`relative w-full min-w-0 flex-1 px-4 py-4 wrap-anywhere md:px-6 ${focus ? '' : 'max-w-[80rem]'}`}
        >
          {props.children}
        </main>
      </div>
    </div>
  );
}

import type { JSX, ReactNode, Ref } from 'react';
import { TraceMark } from '../../components/trace-mark.js';
import { AuthArt } from './auth-art.js';

function AuthBrand(): JSX.Element {
  return (
    <a href="#/sign-in" className="inline-flex items-center gap-2.5 text-fg no-underline">
      <TraceMark size={28} />
      <span className="text-lg font-semibold tracking-tight">relay</span>
      <span aria-hidden="true" className="inline-block h-3.5 w-[7px] bg-accent" />
    </a>
  );
}

/**
 * The app preview's signed-out frame (D-2484): the brand and a narrow form column on the left,
 * and a decorative trace on a dot grid on the right from `lg` up. Sign-in and the access pages
 * both draw it, so the two never drift.
 */
export function AuthFrame(props: {
  shell: string;
  signupArt?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <main
      data-auth-shell={props.shell}
      className="grid min-h-dvh bg-bg text-fg lg:grid-cols-[minmax(360px,1fr)_minmax(0,1.25fr)]"
    >
      <section className="flex min-h-dvh flex-col bg-surface px-8 py-8 sm:px-[clamp(1.5rem,5vw,4.5rem)]">
        <AuthBrand />
        <div data-auth-content className="my-auto grid w-full max-w-[23.75rem] gap-[18px] py-8">
          {props.children}
        </div>
      </section>
      <AuthArt signup={props.signupArt === true} />
    </main>
  );
}

/** The large heading of a signed-out page; focusable, so a step swap can move focus to it. */
export function AuthTitle({
  children,
  headingRef,
}: {
  children: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}): JSX.Element {
  return (
    <h1
      ref={headingRef}
      tabIndex={-1}
      className="m-0 text-[28px] leading-[34px] font-semibold tracking-tight outline-none"
    >
      {children}
    </h1>
  );
}

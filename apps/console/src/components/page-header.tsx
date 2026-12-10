import type { JSX, ReactNode, Ref } from 'react';

/**
 * A page's head as in the app preview (D-1986): a mono caps eyebrow that says what the page
 * covers, the one `<h1>`, an optional help control beside it, and the page's actions at the
 * far end, wrapping under the title on a narrow screen.
 */
export function PageHeader({
  titleId,
  title,
  eyebrow,
  help,
  actions,
  headingRef,
}: {
  titleId: string;
  title: ReactNode;
  eyebrow?: ReactNode;
  help?: ReactNode;
  actions?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}): JSX.Element {
  return (
    <div data-page-header className="mb-4 flex flex-wrap items-end gap-x-4 gap-y-2">
      <div className="grid min-w-0 flex-[1_1_20rem] gap-1">
        {eyebrow !== undefined && (
          <p data-eyebrow className="m-0 label-caps text-fg-muted">
            {eyebrow}
          </p>
        )}
        {/* The title's margin moves to the row, so "?" centres on the words, not words plus gap. */}
        <div className="flex min-w-0 items-center gap-2">
          <h1 id={titleId} ref={headingRef} tabIndex={-1} className="m-0 min-w-0">
            {title}
          </h1>
          {help}
        </div>
      </div>
      {actions !== undefined && (
        <div className="flex flex-wrap items-center gap-3 text-sm">{actions}</div>
      )}
    </div>
  );
}

import { useState, type JSX } from 'react';
import { monogram } from './integration-vendor.js';

/** Where an integration's mark files are served, same-origin, for each theme. */
export interface MarkFiles {
  readonly light: string;
  /** Null when the mark has one file for both themes. */
  readonly dark: string | null;
}

const SIZES = {
  sm: 'size-4 text-[9px]',
  md: 'size-6 text-[11px]',
  lg: 'size-8 text-xs',
} as const;

/**
 * An integration's mark on a neutral badge (REQ-511): its own files when it has them, shown
 * as they are, else a Plex Mono monogram. Decorative by default, since the name sits beside
 * it; pass `labelled` where the mark stands alone.
 */
export function IntegrationMark(props: {
  name: string;
  files?: MarkFiles | null;
  size?: keyof typeof SIZES;
  labelled?: boolean;
}): JSX.Element {
  const { name, files } = props;
  const size = SIZES[props.size ?? 'sm'];
  const alt = props.labelled === true ? name : '';
  // A file that won't load (removed since the list was read, or a tab the server won't serve it
  // to) falls back to the monogram rather than a broken-image icon.
  // Keyed by URL, so a new upload (a new hash in the URL) gets its own try.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = () => {
    if (files !== undefined && files !== null) setFailedUrl(files.light);
  };
  const badge = `inline-flex shrink-0 items-center justify-center overflow-hidden rounded-control border border-border bg-surface ${size}`;
  if (files !== undefined && files !== null && failedUrl !== files.light) {
    return (
      <span className={`${badge} p-px`} data-mark="file">
        {files.dark === null ? (
          <img src={files.light} alt={alt} className="size-full object-contain" onError={failed} />
        ) : (
          <>
            <img
              src={files.light}
              alt={alt}
              className="mark-light size-full object-contain"
              onError={failed}
            />
            <img
              src={files.dark}
              alt={alt}
              className="mark-dark size-full object-contain"
              onError={failed}
            />
          </>
        )}
      </span>
    );
  }
  return (
    <span
      className={`${badge} font-mono leading-none font-medium text-fg-muted`}
      data-mark="monogram"
      {...(props.labelled === true ? { role: 'img', 'aria-label': name } : { 'aria-hidden': true })}
    >
      {monogram(name)}
    </span>
  );
}

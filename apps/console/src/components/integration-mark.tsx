import type { JSX } from 'react';

/** Where an integration's mark files are served, same-origin, for each theme. */
export interface MarkFiles {
  readonly light: string;
  /** Null when the mark has one file for both themes. */
  readonly dark: string | null;
}

/*
 * The vendor behind each first-party step type (REQ-511). Relay ships no vendor logo files, as
 * they are the vendors' trademarks, so these always show the monogram.
 */
const FIRST_PARTY_VENDORS: ReadonlyArray<readonly [prefix: string, vendor: string]> = [
  ['slack_', 'Slack'],
  ['sheets_', 'Google Sheets'],
  ['airtable_', 'Airtable'],
  ['notion_', 'Notion'],
  ['send_email', 'Email'],
];

/** The vendor a step type talks to, or null for a type that isn't one vendor's. */
export function vendorOf(type: string): string | null {
  return FIRST_PARTY_VENDORS.find(([prefix]) => type.startsWith(prefix))?.[1] ?? null;
}

/**
 * The integration a step calls, for its mark: a first-party step's vendor, or the imported
 * integration a `call_operation` step names (REQ-494).
 */
export function stepVendor(type: string, params: unknown): string | null {
  if (type === 'call_operation') {
    if (typeof params !== 'object' || params === null || !('integration' in params)) return null;
    const { integration } = params;
    return typeof integration === 'string' && integration !== '' ? integration : null;
  }
  return vendorOf(type);
}

/**
 * One or two letters for a name: the first letters of its first two words ("Google Sheets" is
 * GS, "shopApi" is SA), else the first two letters of its one word ("Slack" is Sl).
 */
export function monogram(name: string): string {
  const words = name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '');
  const [first, second] = words;
  if (first === undefined) return '?';
  if (second !== undefined)
    return `${Array.from(first)[0] ?? ''}${Array.from(second)[0] ?? ''}`.toUpperCase();
  const [a = '', b = ''] = Array.from(first);
  return `${a.toUpperCase()}${b.toLowerCase()}`;
}

const SIZES = {
  sm: 'size-4 text-[9px]',
  md: 'size-6 text-[11px]',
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
  const badge = `inline-flex shrink-0 items-center justify-center overflow-hidden rounded-control border border-border bg-surface ${size}`;
  if (files !== undefined && files !== null) {
    return (
      <span className={`${badge} p-px`} data-mark="file">
        {files.dark === null ? (
          <img src={files.light} alt={alt} className="size-full object-contain" />
        ) : (
          <>
            <img src={files.light} alt={alt} className="mark-light size-full object-contain" />
            <img src={files.dark} alt={alt} className="mark-dark size-full object-contain" />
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

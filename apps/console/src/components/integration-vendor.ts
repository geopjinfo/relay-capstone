/*
 * The vendor behind each first-party step type (REQ-511). Relay ships no vendor logo files, as
 * they are the vendors' trademarks, so these always show the monogram.
 */
const FIRST_PARTY_VENDORS: ReadonlyArray<readonly [prefix: string, vendor: string]> = [
  ['slack_', 'Slack'],
  ['sheets_', 'Google Sheets'],
  ['airtable_', 'Airtable'],
  ['notion_', 'Notion'],
];

/** The vendor a step type talks to, or null for a type that isn't one vendor's. */
export function vendorOf(type: string): string | null {
  if (type === 'send_email') return 'Email';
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
    // Publish takes only a literal name; a template here is a draft that won't publish.
    return typeof integration === 'string' && integration !== '' && !integration.includes('{{')
      ? integration
      : null;
  }
  return vendorOf(type);
}

/**
 * One or two letters for a name: the first letters of its first two words ("Google Sheets" is
 * GS, "shopApi" is SA), else the first two letters of its one word ("Slack" is Sl). Names here
 * are imported integration names (ASCII letters, digits and _) or the fixed vendor names above,
 * so code points can stand in for graphemes.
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

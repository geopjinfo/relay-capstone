import { readFileSync } from 'node:fs';

/** The list shipped with the api; `pnpm disposable:refresh` regenerates it (REQ-724). */
export const DISPOSABLE_DOMAINS_FILE = new URL(
  '../../data/disposable-domains.txt',
  import.meta.url,
);

/** Reads a one-domain-per-line list; `#` lines are comments. Throws when it can't be read. */
export function loadDisposableDomains(
  file: URL | string = DISPOSABLE_DOMAINS_FILE,
): ReadonlySet<string> {
  const domains = new Set<string>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const d = line.trim().toLowerCase();
    if (d !== '' && !d.startsWith('#')) domains.add(d);
  }
  return domains;
}

/**
 * Whether the address's domain, or any domain it sits under, is on the list: a throwaway service
 * often hands out subdomains (`x.mailinator.com`), so an exact match alone is easy to dodge.
 */
export function isDisposableEmail(email: string, domains: ReadonlySet<string>): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const labels = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .split('.');
  // Stop before the last label: a bare TLD is never a match.
  for (let i = 0; i < labels.length - 1; i++) {
    if (domains.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

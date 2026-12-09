// The site's legal documents (REQ-784). A page edited in substance gets a new version here and in
// its HTML, so a later sign-up can record the version a user accepted; the site test keeps both equal.

export interface LegalPage {
  readonly id: 'terms' | 'privacy' | 'acceptable-use';
  readonly path: string;
  readonly title: string;
  /** The footer link text. */
  readonly label: string;
  /** The date the text took effect, shown on the page as "Version YYYY-MM-DD". */
  readonly version: string;
}

export const LEGAL_PAGES: readonly LegalPage[] = [
  {
    id: 'terms',
    path: '/terms.html',
    title: 'Terms of service',
    label: 'Terms',
    version: '2026-12-09',
  },
  {
    id: 'privacy',
    path: '/privacy.html',
    title: 'Privacy notice',
    label: 'Privacy',
    version: '2026-12-09',
  },
  {
    id: 'acceptable-use',
    path: '/acceptable-use.html',
    title: 'Acceptable use policy',
    label: 'Acceptable use',
    version: '2026-12-09',
  },
];

/** Where anyone reports abuse of a Relay install that George Joseph runs. */
export const ABUSE_ADDRESS = 'abuse@georgepj.me';

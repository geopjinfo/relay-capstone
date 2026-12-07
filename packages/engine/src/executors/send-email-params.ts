/** The checks `send_email`'s part-two params share between publish and the executor (REQ-463). */

/** Longest HTML body sent, in characters, after templates (REQ-463). */
export const SEND_EMAIL_HTML_MAX = 200_000;
/** Most files one email carries (REQ-463). */
export const SEND_EMAIL_ATTACHMENTS_MAX = 10;
/** All of one email's files together, in bytes, as fetched (REQ-463, D-1342). */
export const SEND_EMAIL_ATTACHMENT_BYTES_MAX = 10 * 1024 * 1024;
const FILENAME_MAX = 255;
// A file name is one path segment a mail client shows and saves: no separators, no C0 or C1
// controls, and no bidi controls, which could show invoice<RLO>fdp.exe as invoiceexe.pdf.
// eslint-disable-next-line no-control-regex
const FILENAME_BAD = /[/\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export interface ParamProblem {
  readonly path: string;
  readonly message: string;
}

/** Why a name can't be an attachment's file name, or null when it can. */
export function filenameProblem(name: string): string | null {
  if (name === '' || name.trim() === '') return 'an attachment name can’t be empty';
  if (name.length > FILENAME_MAX)
    return `an attachment name is at most ${String(FILENAME_MAX)} characters`;
  if (name === '.' || name === '..' || FILENAME_BAD.test(name))
    return 'an attachment name can’t be . or .., or hold a slash, a backslash or a control character';
  return null;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isFetchableUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const protocol = new URL(value).protocol;
  return protocol === 'https:' || protocol === 'http:';
}

/**
 * A literal URL must be http or https. A templated one is checked at run time, but when the
 * author wrote its scheme before the first template, that part must already say http or https.
 */
function literalPrefixFetchable(url: string): boolean {
  const at = url.indexOf('{{');
  if (at === -1) return isFetchableUrl(url);
  const prefix = url.slice(0, at).toLowerCase();
  if (!prefix.includes(':')) return true;
  return prefix.startsWith('https://') || prefix.startsWith('http://');
}

/** What publish refuses in `attachments`, beyond its catalog type (REQ-463). */
export function sendEmailParamProblems(params: Readonly<Record<string, unknown>>): ParamProblem[] {
  const attachments = params['attachments'];
  if (!isRecord(attachments)) return [];
  const problems: ParamProblem[] = [];
  const entries = Object.entries(attachments);
  if (entries.length > SEND_EMAIL_ATTACHMENTS_MAX) {
    problems.push({
      path: 'attachments',
      message: `attachments takes at most ${String(SEND_EMAIL_ATTACHMENTS_MAX)} files`,
    });
  }
  for (const [name, url] of entries) {
    const bad = filenameProblem(name);
    if (bad !== null) {
      problems.push({ path: 'attachments', message: bad });
    } else if (typeof url !== 'string') {
      // The path stays `attachments`: a name like a.pdf would read as nested keys.
      problems.push({
        path: 'attachments',
        message: `attachment ${name} is the URL to fetch it from, or a template for one`,
      });
    } else if (!literalPrefixFetchable(url)) {
      problems.push({
        path: 'attachments',
        message: `attachment ${name} needs an http or https URL`,
      });
    }
  }
  return problems;
}

/** Whether a node uses part two's params, so its run needs a worker that sends them (REQ-463). */
export function usesSendEmailRich(node: {
  readonly type: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  if (node.type !== 'send_email') return false;
  const params = node.params ?? {};
  const attachments = params['attachments'];
  return (
    Object.hasOwn(params, 'html') ||
    (attachments !== undefined && (!isRecord(attachments) || Object.keys(attachments).length > 0))
  );
}

/** The checks `send_email`'s part-two params share between publish and the executor (REQ-463). */

/** Longest HTML body sent, in characters, after templates (REQ-463). */
export const SEND_EMAIL_HTML_MAX = 200_000;
/** Most files one email carries (REQ-463). */
export const SEND_EMAIL_ATTACHMENTS_MAX = 10;
/** All of one email's files together, in bytes, as fetched (REQ-463, D-1342). */
export const SEND_EMAIL_ATTACHMENT_BYTES_MAX = 10 * 1024 * 1024;
const FILENAME_MAX = 255;
// A file name is one path segment a mail client shows and saves: no separators, no controls.
// eslint-disable-next-line no-control-regex
const FILENAME_BAD = /[/\\\u0000-\u001f\u007f]/;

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
      problems.push({
        path: `attachments.${name}`,
        message: 'an attachment is the URL to fetch it from, or a template for one',
      });
    } else if (!url.includes('{{') && !isFetchableUrl(url)) {
      problems.push({ path: `attachments.${name}`, message: 'an attachment URL is http or https' });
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
  return Object.hasOwn(params, 'html') || Object.hasOwn(params, 'attachments');
}

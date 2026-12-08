import type { TemplateDetail, TemplateInstantiateRequest } from '@relay/contract';

/** Where a template keeps its webhook secret; the wizard asks for it on its own step. */
export const SECRET_POINTER = '/trigger/secret';
const WORKFLOW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;
// The contract's SECRET_NAME_PATTERN and REDACTED; the console imports contract types only, and a
// unit test keeps these equal.
export const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const REDACTED = '[Redacted]';

/** `credential`: a header the template ships redacted, so the form must fill it (REQ-344). */
export type FieldKind = 'text' | 'number' | 'boolean' | 'json' | 'credential';

/** Where a credential comes from: pasted into the workflow, or a stored secret by name. */
export type CredentialSource = 'token' | 'secret';

/** One editable template field as the form holds it. */
export interface FieldDraft {
  readonly label: string;
  readonly pointer: string;
  readonly kind: FieldKind;
  /** The input's text; for a boolean, 'true' or 'false'. */
  readonly text: string;
  /** A number field whose template value is whole, such as a step cap. */
  readonly integer?: boolean;
  /** A credential's source; `text` is then the token or the secret's name. */
  readonly source?: CredentialSource;
  /** A credential that is an `http_request` header value, so a stored secret may fill it. */
  readonly header?: boolean;
}

export interface UseDraft {
  readonly name: string;
  /** Blank: the template's id, with `_2`, `_3` added when it is taken. */
  readonly id: string;
  readonly fields: readonly FieldDraft[];
  readonly secret: { readonly mode: 'generate' } | { readonly mode: 'own'; readonly value: string };
}

/** The value at an RFC 6901 pointer, or undefined when it doesn't resolve. */
export function valueAt(root: unknown, pointer: string): unknown {
  let at = root;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, token)) return undefined;
    at = Reflect.get(at, token);
  }
  return at;
}

const HEADER = /^\/nodes\/(\d+)\/params\/headers\/[^/]+$/;

/**
 * An `http_request` header value: the only credential the form may fill with a stored secret,
 * as the engine's `refAllowedAt` allows a reference there. A saved template can strip other
 * values too (REQ-345), which are asked for as plain hidden values.
 */
export function isHeaderField(t: TemplateDetail, pointer: string): boolean {
  const index = HEADER.exec(pointer)?.[1];
  return index !== undefined && t.definition.nodes[Number(index)]?.type === 'http_request';
}

function draftOf(label: string, pointer: string, value: unknown, header: boolean): FieldDraft {
  // Never prefilled: the marker isn't a token, and sending it back would be refused anyway.
  if (value === REDACTED) {
    return { label, pointer, kind: 'credential', text: '', source: 'token', header };
  }
  if (typeof value === 'string') return { label, pointer, kind: 'text', text: value };
  if (typeof value === 'number') {
    return {
      label,
      pointer,
      kind: 'number',
      text: String(value),
      integer: Number.isInteger(value),
    };
  }
  if (typeof value === 'boolean') return { label, pointer, kind: 'boolean', text: String(value) };
  return { label, pointer, kind: 'json', text: JSON.stringify(value ?? null, null, 2) };
}

/** The form's starting point: the template's own name and values, a generated secret. */
export function initialDraft(t: TemplateDetail): UseDraft {
  return {
    name: t.name,
    id: '',
    fields: t.fields
      .filter((f) => f.pointer !== SECRET_POINTER)
      .map((f) =>
        draftOf(f.label, f.pointer, valueAt(t.definition, f.pointer), isHeaderField(t, f.pointer)),
      ),
    secret: { mode: 'generate' },
  };
}

export const hasWebhookSecret = (t: TemplateDetail): boolean => t.trigger_type === 'webhook';

export type Problems = Readonly<Record<string, string>>;

/**
 * The instantiate body, or what to fix first, keyed by `name`, `id`, `secret` or a field's
 * pointer. Checks only what the form can know; the api checks the rest.
 */
export function requestOf(
  t: TemplateDetail,
  d: UseDraft,
): { ok: true; body: TemplateInstantiateRequest } | { ok: false; problems: Problems } {
  const problems: Record<string, string> = {};
  const name = d.name.trim();
  if (name === '') problems['name'] = 'Give the workflow a name.';
  else if (name.length > 200) problems['name'] = 'Use at most 200 characters.';
  const id = d.id.trim();
  if (id !== '' && !WORKFLOW_ID.test(id)) {
    problems['id'] = 'Use up to 60 letters, digits, _ or -, starting with a letter or digit.';
  }
  const values: Record<string, unknown> = {};
  for (const f of d.fields) {
    if (f.kind === 'text') {
      // A saved template can mask part of a string, such as a URL's api key (REQ-345).
      if (f.text.includes(REDACTED))
        problems[f.pointer] = `Replace ${REDACTED} with the real value.`;
      else values[f.pointer] = f.text;
    } else if (f.kind === 'credential') {
      const problem = credentialProblem(f);
      if (problem !== null) problems[f.pointer] = problem;
      // A paste often carries a trailing newline, which would end up inside the header.
      else values[f.pointer] = f.source === 'secret' ? { $secret: f.text.trim() } : f.text.trim();
    } else if (f.kind === 'boolean') values[f.pointer] = f.text === 'true';
    else if (f.kind === 'number') {
      // What a number box accepts; Number() alone would also take '0x10' and 'Infinity'.
      const text = f.text.trim();
      const n = Number(text);
      if (!/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) || !Number.isFinite(n)) {
        problems[f.pointer] = 'Enter a number.';
      } else if (f.integer === true && !Number.isInteger(n)) {
        problems[f.pointer] = 'Enter a whole number.';
      } else values[f.pointer] = n;
    } else {
      try {
        const parsed: unknown = JSON.parse(f.text);
        values[f.pointer] = parsed;
      } catch {
        problems[f.pointer] = 'Enter valid JSON.';
      }
    }
  }
  let webhookSecret: string | undefined;
  if (hasWebhookSecret(t) && d.secret.mode === 'own') {
    const length = d.secret.value.length;
    if (length < 16 || length > 256) problems['secret'] = 'Use 16 to 256 characters.';
    else webhookSecret = d.secret.value;
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems };
  return {
    ok: true,
    body: {
      name,
      ...(id === '' ? {} : { id }),
      ...(Object.keys(values).length === 0 ? {} : { values }),
      ...(webhookSecret === undefined ? {} : { webhook_secret: webhookSecret }),
    },
  };
}

function credentialProblem(f: FieldDraft): string | null {
  if (f.source === 'secret') {
    return SECRET_NAME.test(f.text.trim())
      ? null
      : "Enter the stored secret's name: a letter, then letters, digits or _ (at most 64).";
  }
  if (f.text.trim() !== '') return null;
  return f.header === false ? 'Enter the value.' : 'Enter the token, or use a stored secret.';
}

/** How Review shows a credential: never its token. */
export function credentialSummary(f: FieldDraft): string {
  if (f.source === 'secret') {
    const name = f.text.trim();
    return name === '' ? 'Not set' : `Stored secret ${name}`;
  }
  return f.text.trim() === '' ? 'Not set' : 'Set (hidden)';
}

/** The "Before you publish" list for a new draft. */
export function beforePublish(t: TemplateDetail, secretShown: boolean): string[] {
  return [
    ...(secretShown ? ['Copy the webhook secret now. Relay shows it only this once.'] : []),
    ...(hasWebhookSecret(t)
      ? ['Give the sender the webhook URL and secret, and keep the secret out of chat and email.']
      : []),
    ...(t.fields.some((f) => f.pointer !== SECRET_POINTER)
      ? ['Check every setting against your own systems; the template ships example values.']
      : []),
    ...(t.fields.some(
      (f) =>
        f.pointer !== SECRET_POINTER &&
        valueAt(t.definition, f.pointer) === REDACTED &&
        isHeaderField(t, f.pointer),
    )
      ? [
          'A stored secret is checked when you publish, and needs RELAY_SECRETS on. A pasted token is kept in the workflow and shown as [Redacted].',
        ]
      : []),
    'Try the draft with a sample in the builder before you publish it.',
    ...(t.definition.nodes.some((n) => n.type === 'approval')
      ? ['Decide who approves the approval steps.']
      : []),
    'Publish from the builder when the checks pass. Until then nothing runs.',
  ];
}

import type { StepType } from '../catalog/catalog.js';
import type { ValueEncoder } from './resolve.js';

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text that shows as itself inside an HTML element or a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

const escapeValue: ValueEncoder = (text) => escapeHtml(text);

const ENCODERS: Readonly<
  Partial<Record<StepType, Readonly<Partial<Record<string, ValueEncoder>>>>>
> = {
  // REQ-463: run data and model output in an email's HTML show as text, never as markup.
  send_email: { html: escapeValue },
};

/** Per node type, the params whose substituted values land in HTML. */
export function htmlEncodersFor(type: StepType): Readonly<Partial<Record<string, ValueEncoder>>> {
  return ENCODERS[type] ?? {};
}

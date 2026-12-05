import { stripTypeScriptTypes } from 'node:module';
import { codeError, type CodeError } from './protocol.js';

export type CodeLanguage = 'javascript' | 'typescript';

export type PreparedSource =
  | { readonly ok: true; readonly source: string }
  | { readonly ok: false; readonly error: CodeError };

/**
 * Wraps a step's body as `function (input)` and, for TypeScript, strips the types. The opening
 * line has no newline, so a guest stack trace's line numbers match the editor's.
 */
export function prepareSource(body: string, language: CodeLanguage): PreparedSource {
  const wrapped = `(function (input) {${body}\n})`;
  if (language === 'javascript') return { ok: true, source: wrapped };
  try {
    // Strip mode blanks the types in place, so columns hold too; transform mode would move them.
    return { ok: true, source: stripTypeScriptTypes(wrapped, { mode: 'strip' }) };
  } catch (err) {
    return {
      ok: false,
      error: codeError('syntax', err instanceof Error ? err.message : String(err)),
    };
  }
}

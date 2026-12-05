import { Script } from 'node:vm';
import { prepareSource } from '@relay/code-sandbox';

/**
 * Publish's compile check for a code step (REQ-497, D-956): strip the types as the sandbox will,
 * then let V8 parse the result without running it. `node:vm` is only a parser here, never a
 * sandbox; the code runs in QuickJS on the worker.
 */
export function codeSyntaxError(
  source: string,
  language: 'javascript' | 'typescript',
): string | null {
  const prepared = prepareSource(source, language);
  if (!prepared.ok) return prepared.error.message;
  try {
    new Script(prepared.source, { filename: 'step.js' });
    return null;
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
}

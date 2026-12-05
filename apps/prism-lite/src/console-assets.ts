import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** The ops console's two files (REQ-531), read once at startup. */
export interface ConsoleAssets {
  readonly html: string;
  readonly script: string;
  readonly csp: string;
}

const STYLE = /<style>([\s\S]*?)<\/style>/;

/** Builds the page's CSP: its one inline style is allowed by hash, nothing else inline. */
export function consoleAssets(html: string, script: string): ConsoleAssets {
  const styles = html.match(new RegExp(STYLE.source, 'g')) ?? [];
  const style = STYLE.exec(html)?.[1];
  // A second style block, or none, would mean the hash below no longer covers the page.
  if (styles.length !== 1 || style === undefined)
    throw new Error('ops console page must hold exactly one <style> block');
  // The browser hashes the parsed text, and parsing turns CRLF and lone CR into LF.
  const hash = createHash('sha256').update(style.replace(/\r\n?/g, '\n')).digest('base64');
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    `style-src 'sha256-${hash}'`,
    "connect-src 'self'",
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return { html, script, csp };
}

/** The files sit in the package's console folder, beside src and dist alike. */
export function loadConsoleAssets(dir = new URL('../console/', import.meta.url)): ConsoleAssets {
  return consoleAssets(
    readFileSync(new URL('index.html', dir), 'utf8'),
    readFileSync(new URL('app.js', dir), 'utf8'),
  );
}

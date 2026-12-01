import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { RUN_STATUSES, STEP_STATUSES } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  claimProblems,
  GLOSSARY,
  RUN_LABELS,
  STEP_LABELS,
  statusLabel,
  VERBS,
} from '../../src/copy/copy.js';

const srcDir = fileURLToPath(new URL('../../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

// Attributes a person reads or hears; class names, ids and hrefs are not copy.
const READ_ATTRIBUTES = new Set([
  'aria-label',
  'aria-description',
  'title',
  'placeholder',
  'alt',
  'label',
]);

/** Every string a person sees or hears in one file: JSX text and readable attributes. */
function uiStrings(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.getText().replace(/\s+/g, ' ').trim();
      if (text !== '') found.push(text);
    } else if (ts.isJsxAttribute(node) && READ_ATTRIBUTES.has(node.name.getText())) {
      const init = node.initializer;
      if (init !== undefined && ts.isStringLiteral(init)) found.push(init.text);
      if (init !== undefined && ts.isJsxExpression(init) && init.expression !== undefined) {
        const e = init.expression;
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) found.push(e.text);
      }
    } else if (
      ts.isJsxExpression(node) &&
      node.expression !== undefined &&
      (ts.isStringLiteral(node.expression) ||
        ts.isNoSubstitutionTemplateLiteral(node.expression)) &&
      ts.isJsxElement(node.parent)
    ) {
      found.push(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('voice and copy (REQ-307)', () => {
  it('REQ-307: run statuses read as the brand labels', () => {
    expect(RUN_STATUSES.map((s) => RUN_LABELS[s])).toEqual([
      'Queued',
      'Running',
      'Waiting for approval',
      'Succeeded',
      'Failed',
      'Cancelled',
    ]);
  });

  it('REQ-307: step statuses have their own map, and a retry says when', () => {
    for (const s of STEP_STATUSES) expect(STEP_LABELS[s]).toBeTruthy();
    expect(statusLabel('dispatching')).toBe('Sending');
    expect(statusLabel('waiting')).toBe('Waiting');
    expect(statusLabel('retry_wait')).toBe('Retrying');
    expect(statusLabel('retry_wait', 29.2)).toBe('Retrying in 30 s');
    expect(statusLabel('retry_wait', -3)).toBe('Retrying in 0 s');
    expect(statusLabel('waiting_approval')).toBe('Waiting for approval');
    expect(statusLabel('pending')).toBe('Waiting for a decision');
    // A status the console doesn't know yet still shows, as the api sent it.
    expect(statusLabel('paused_by_admin')).toBe('paused_by_admin');
  });

  it('REQ-307: buttons are verbs that name the outcome', () => {
    for (const verb of Object.values(VERBS)) {
      expect(verb).toMatch(/^[A-Z][a-z-]+( [a-z0-9-]+)*$/);
      expect(claimProblems(verb)).toEqual([]);
    }
  });

  it('REQ-307: the glossary pairs each plain term with one sentence', () => {
    const terms = GLOSSARY.map((g) => g.term);
    expect(new Set(terms).size).toBe(terms.length);
    for (const term of ['Run', 'Step', 'Approval', 'Retry', 'Step key', 'Effectively once']) {
      expect(terms).toContain(term);
    }
    for (const g of GLOSSARY) expect(g.plain).toMatch(/^[A-Z].*\.$/);
  });

  it('REQ-307: the claims check catches overclaims, alarm words and "we"', () => {
    for (const bad of [
      'Delivered exactly-once',
      'Relay never fails',
      'Oops, that broke',
      'Saved!',
      'We retried the call',
      'OK',
      'Something went wrong',
    ]) {
      expect(claimProblems(bad), bad).not.toEqual([]);
    }
    for (const good of [
      'Effectively once: nothing was sent twice.',
      'Retried 6 times over 4 min',
      'Approve and continue',
    ]) {
      expect(claimProblems(good), good).toEqual([]);
    }
  });

  it('REQ-307: no console string breaks the voice rules or overclaims', () => {
    const files = sourceFiles(srcDir).filter((f) => f.endsWith('.tsx'));
    expect(files.length).toBeGreaterThan(20);
    const problems: string[] = [];
    for (const file of files) {
      for (const text of uiStrings(file)) {
        for (const why of claimProblems(text)) problems.push(`${file}: "${text}" (${why})`);
      }
    }
    const catalogue = [
      ...Object.values(RUN_LABELS),
      ...Object.values(STEP_LABELS),
      ...GLOSSARY.flatMap((g) => [g.term, g.plain]),
    ];
    for (const text of catalogue) {
      for (const why of claimProblems(text)) problems.push(`copy.ts: "${text}" (${why})`);
    }
    expect(problems).toEqual([]);
  });
});

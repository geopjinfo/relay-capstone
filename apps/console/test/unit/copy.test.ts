import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { RUN_STATUSES, STEP_STATUSES } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  claimProblems,
  APPROVAL_LABELS,
  EMPTY_STATES,
  GLOSSARY,
  RUN_LABELS,
  STEP_LABELS,
  statusLabel,
  VERBS,
  WORKFLOW_LABELS,
  HINTS,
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
  'message',
  'heading',
  'description',
  'empty',
]);

/** Literal text inside an expression: plain strings, and the fixed parts of a template. */
function literalTexts(node: ts.Node): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
  }
  return [];
}

/** Strings a JSX expression can render: through `&&`, `??`, `||`, ternaries and templates. */
function renderedTexts(node: ts.Expression): string[] {
  const direct = literalTexts(node);
  if (direct.length > 0) return direct;
  if (ts.isParenthesizedExpression(node)) return renderedTexts(node.expression);
  if (ts.isConditionalExpression(node)) {
    return [...renderedTexts(node.whenTrue), ...renderedTexts(node.whenFalse)];
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return renderedTexts(node.right);
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      return [...renderedTexts(node.left), ...renderedTexts(node.right)];
    }
    if (op === ts.SyntaxKind.PlusToken) {
      return [...renderedTexts(node.left), ...renderedTexts(node.right)];
    }
  }
  return [];
}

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
        found.push(...renderedTexts(init.expression));
      }
    } else if (
      ts.isJsxExpression(node) &&
      node.expression !== undefined &&
      (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
    ) {
      found.push(...renderedTexts(node.expression));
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
      'Region us-east-1',
      'No',
    ]) {
      expect(claimProblems(good), good).toEqual([]);
    }
  });

  it('REQ-307: the scan reads strings inside conditions, ternaries and templates', () => {
    const file = join(tmpdir(), 'relay-copy-scan.tsx');
    writeFileSync(
      file,
      [
        'export const A = (p: { x: boolean; n: number }) => (',
        '  <p title={p.x ? "Tip one" : "Tip two"}>',
        "    {p.x && ' Reload the page.'}",
        "    {p.x ? 'Shown' : 'Hidden'}",
        '    {`Step ${p.n} done`}',
        '    <Banner message="Saved" heading={`Run ${p.n}`} />',
        '  </p>',
        ');',
      ].join('\n'),
    );
    expect(uiStrings(file).map((t) => t.trim())).toEqual([
      'Tip one',
      'Tip two',
      'Reload the page.',
      'Shown',
      'Hidden',
      'Step',
      'done',
      'Saved',
      'Run',
      '',
    ]);
  });

  it('REQ-307: no console string breaks the voice rules or overclaims', () => {
    const files = sourceFiles(srcDir).filter((f) => f.endsWith('.tsx'));
    expect(files.length).toBeGreaterThan(20);
    const problems: string[] = [];
    for (const file of files) {
      for (const text of uiStrings(file)
        .map((t) => t.trim())
        .filter((t) => t !== '')) {
        for (const why of claimProblems(text)) problems.push(`${file}: "${text}" (${why})`);
      }
    }
    const catalogue = [
      ...Object.values(RUN_LABELS),
      ...Object.values(STEP_LABELS),
      ...Object.values(APPROVAL_LABELS),
      ...Object.values(WORKFLOW_LABELS),
      ...Object.values(VERBS),
      ...GLOSSARY.flatMap((g) => [g.term, g.plain, g.example]),
      ...Object.values(HINTS),
    ];
    for (const text of catalogue) {
      for (const why of claimProblems(text)) problems.push(`copy.ts: "${text}" (${why})`);
    }
    expect(problems).toEqual([]);
  });
});

describe('glossary examples (REQ-364)', () => {
  it('REQ-364: every glossary term has one worked example, a full sentence', () => {
    for (const g of GLOSSARY) {
      expect(g.example).toMatch(/^[A-Z0-9].*\.$/);
      expect(g.example).not.toBe(g.plain);
    }
  });
});

describe('teaching empty states (REQ-366)', () => {
  const entries = Object.entries(EMPTY_STATES);

  it('REQ-366: each screen has a title, one concept sentence, one action and one link', () => {
    expect(Object.keys(EMPTY_STATES).sort()).toEqual([
      'decidedApprovals',
      'pendingApprovals',
      'runs',
      'workflows',
    ]);
    for (const [, e] of entries) {
      expect(e.title).not.toBe('');
      // One sentence: a single full stop, at the end.
      expect(e.concept).toMatch(/^[^.]+\.$/);
      expect(e.action.label).not.toBe('');
      expect(e.action.href).toMatch(/^(#\/|\/docs$)/);
      expect(e.link.label).not.toBe('');
      expect(e.link.href).toMatch(/^https:\/\/github\.com\/[^#]+#[a-z-]+$/);
    }
  });

  it("REQ-366: the concept is the glossary sentence for the screen's term", () => {
    const plain = (term: string) => GLOSSARY.find((g) => g.term === term)?.plain;
    expect(EMPTY_STATES.workflows.concept).toBe(plain('Workflow'));
    expect(EMPTY_STATES.runs.concept).toBe(plain('Run'));
    expect(EMPTY_STATES.pendingApprovals.concept).toBe(plain('Approval'));
    expect(EMPTY_STATES.decidedApprovals.concept).toBe(plain('Approval'));
  });

  it('REQ-366: the empty-state words pass the voice check', () => {
    const problems = entries.flatMap(([key, e]) =>
      [e.title, e.concept, e.action.label, e.link.label].flatMap((text) =>
        claimProblems(text).map((why) => `${key}: "${text}" (${why})`),
      ),
    );
    expect(problems).toEqual([]);
  });
});

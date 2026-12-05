// node scripts/comment-check.mjs (REQ-651): the comment rules in CODING_STANDARDS §14 that a
// script can judge. Banners and dividers, "This function..." openers, and TODOs without a REQ or
// D id fail; whether a comment explains why stays with the reviewer. `pnpm lint` runs it.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOTS = ['apps', 'packages', 'scripts', 'examples', 'test'];
const SOURCE = /\.(ts|tsx|mts|js|mjs|cjs)$/;
const SKIP = [
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /\.d\.(ts|mts)$/,
  // Fixtures break rules on purpose; generated files aren't written by hand.
  /^test\/unit\/tooling\/fixtures\//,
  /^packages\/sdk\/src\/generated\//,
];

const RULES = [
  {
    id: 'banner',
    test: (text) => /(^|\s)([-=*#_~+])\2{3,}(\s|$)/.test(text),
    message: 'no banner or divider comments (CODING_STANDARDS §14)',
  },
  {
    id: 'what-opener',
    test: (text) =>
      /^this (function|method|class|file|module|helper|component|hook|type|interface|constant|variable)\b/i.test(
        text,
      ),
    message: 'say why, not what the code is (CODING_STANDARDS §14)',
  },
  {
    id: 'todo',
    test: (text) =>
      /\b(FIXME|XXX|HACK)\b/.test(text) ||
      (/\bTODO\b/.test(text) && !/\bTODO\((REQ-\d{3}[a-z]?|D-\d+)\): \S/.test(text)),
    message:
      'a TODO reads `TODO(REQ-nnn): why`; FIXME, XXX and HACK become TODOs (CODING_STANDARDS §14)',
  },
];

/** The comment's text, one entry per line, without the comment markers. */
function commentLines(raw) {
  const body = raw.startsWith('//')
    ? raw.replace(/^\/\/+/, '')
    : raw.replace(/^\/\*+/, '').replace(/\*+\/$/, '');
  return body.split('\n').map((line) => line.replace(/^\s*\*?\s?/, '').trim());
}

/** Every comment in the file, found from the parse so regex and string text never count. */
function comments(text, file) {
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const seen = new Map();
  const add = (ranges) => {
    for (const r of ranges ?? []) seen.set(r.pos, text.slice(r.pos, r.end));
  };
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    add(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return [...seen].sort(([a], [b]) => a - b);
}

/** Problems in one file's text, as `file:line: message`. */
export function checkComments(text, file) {
  const problems = [];
  for (const [pos, raw] of comments(text, file)) {
    // Directives are tool syntax, not comments for a reader.
    if (/^\/\/\s*(eslint-|@ts-|prettier-ignore)|^\/\*\s*(eslint|global)\b/.test(raw)) continue;
    const startLine = text.slice(0, pos).split('\n').length;
    commentLines(raw).forEach((line, i) => {
      for (const rule of RULES) {
        if (rule.test(line)) problems.push(`${file}:${String(startLine + i)}: ${rule.message}`);
      }
    });
  }
  return problems;
}

/** Tracked source files under the checked roots, relative to the repo root. */
export function sourceFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '--', ...ROOTS], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => SOURCE.test(f) && !SKIP.some((re) => re.test(f)));
}

export function commentCheck(root) {
  return sourceFiles(root).flatMap((f) => checkComments(readFileSync(`${root}/${f}`, 'utf8'), f));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const problems = commentCheck(root);
  for (const p of problems) console.error(p);
  if (problems.length > 0) {
    console.error(`comment-check: ${String(problems.length)} problem(s)`);
    process.exit(1);
  }
}

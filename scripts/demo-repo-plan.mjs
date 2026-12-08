// REQ-505, REQ-506: the demo repository that shows a pull request preview and a deploy on merge.
// Pure pieces here so they're checked without git; scripts/demo-repo.mjs does the file work.

/** A full commit id: the Action is never pinned to a tag or branch (RUNBOOK Pull request previews). */
export const FULL_SHA = /^[0-9a-f]{40}$/;
/** A public GitHub repository's https address. */
export const REPOSITORY =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
/** The demo pull request's branch. */
export const CHANGE_BRANCH = 'raise-expense-limit';

/**
 * The example workflow file pinned to one commit. The leading comment keeps what it says about
 * tokens and forks; only the sentence telling the reader to replace `<sha>` goes, and a line naming
 * the pinned commit comes first (D-1922).
 */
export function pinActions(yaml, sha) {
  if (!FULL_SHA.test(sha)) throw new Error(`--sha must be a full 40-character commit, got ${sha}`);
  if (!yaml.includes('@<sha>')) throw new Error('the example workflow has no @<sha> to pin');
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => !l.startsWith('#'));
  const prose = lines
    .slice(0, start)
    .map((l) => l.replace(/^#\s?/, '').trim())
    .join(' ')
    .split(/(?<=\.)\s+/)
    .filter((sentence) => sentence !== '' && !sentence.includes('<sha>'));
  return [
    `# Pinned to Relay commit ${sha}.`,
    ...wrapComment(prose.join(' ')),
    ...lines.slice(start),
  ]
    .join('\n')
    .replaceAll('@<sha>', `@${sha}`);
}

/** Comment lines of at most 100 characters, as the examples are written. */
function wrapComment(text) {
  const out = [];
  let line = '#';
  for (const word of text.split(' ').filter((w) => w !== '')) {
    if (line.length + 1 + word.length > 100 && line !== '#') {
      out.push(line);
      line = '#';
    }
    line = `${line} ${word}`;
  }
  if (line !== '#') out.push(line);
  return out;
}

/** relay/relay.config.json for the new repository. */
export function relayConfig(repository) {
  if (!REPOSITORY.test(repository))
    throw new Error(`--repository must look like https://github.com/owner/name, got ${repository}`);
  return `${JSON.stringify({ repository }, null, 2)}\n`;
}

/**
 * The demo pull request's edit: the finance approval starts above $250 instead of $100, as a
 * team might decide. A text edit, so the pull request's diff shows only the two changed lines.
 */
export function raiseLimit(text) {
  const edits = [
    ['"right": "100"', '"right": "250"'],
    ['over $100', 'over $250'],
  ];
  let out = text;
  for (const [from, to] of edits) {
    if (out.split(from).length !== 2) throw new Error(`expected ${from} once in the workflow`);
    out = out.replace(from, to);
  }
  JSON.parse(out);
  return out;
}

/** The test case the pull request adds: $200 now skips the approval. */
export const MEDIUM_CASE = {
  trigger: {
    body: { amount_usd: 200, employee_email: 'sam@example.com', description: 'conference ticket' },
  },
  expect: { status: 'succeeded', path: ['is_large', 'auto_ok'], sends: ['auto_ok'] },
};

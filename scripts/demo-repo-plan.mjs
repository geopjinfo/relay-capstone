// REQ-505, REQ-506: the demo repository that shows a pull request preview and a deploy on merge.
// Pure pieces here so they're checked without git; scripts/demo-repo.mjs does the file work.

/** A full commit id: the Action is never pinned to a tag or branch (RUNBOOK Pull request previews). */
export const FULL_SHA = /^[0-9a-f]{40}$/;
/** A public GitHub repository's https address. */
export const REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** The demo pull request's branch. */
export const CHANGE_BRANCH = 'raise-expense-limit';

/**
 * The example workflow file pinned to one commit: its `uses: ...@<sha>` lines, and the comments
 * that name the placeholder, so nothing in the new repository still asks to replace it.
 */
export function pinActions(yaml, sha) {
  if (!FULL_SHA.test(sha)) throw new Error(`--sha must be a full 40-character commit, got ${sha}`);
  if (!yaml.includes('@<sha>')) throw new Error('the example workflow has no @<sha> to pin');
  return yaml.replaceAll('<sha>', sha);
}

/** relay/relay.config.json for the new repository. */
export function relayConfig(repository) {
  if (!REPOSITORY.test(repository))
    throw new Error(`--repository must look like https://github.com/owner/name, got ${repository}`);
  return `${JSON.stringify({ repository }, null, 2)}\n`;
}

/**
 * The demo pull request's edit: the finance approval starts above $250 instead of $100, as a
 * team might decide. Only the condition and the words that state the limit change.
 */
export function raiseLimit(definition) {
  const nodes = definition.nodes.map((n) =>
    n.id === 'is_large' ? { ...n, params: { ...n.params, right: '250' } } : n,
  );
  return {
    ...definition,
    description: definition.description.replace('over $100', 'over $250'),
    nodes,
  };
}

/** The test case the pull request adds: $200 now skips the approval. */
export const MEDIUM_CASE = {
  trigger: {
    body: { amount_usd: 200, employee_email: 'sam@example.com', description: 'conference ticket' },
  },
  expect: { status: 'succeeded', path: ['is_large', 'auto_ok'], sends: ['auto_ok'] },
};

// Release notes for a tag (REQ-375): CHANGELOG.md [Unreleased] plus the evidence from a saved
// `pnpm gate:graded` log, so a tag never ships without a passing gate and zero duplicates.
// Usage: pnpm gate:graded 2>&1 | tee gate.log
//        node scripts/release-notes.mjs --gate-log gate.log [--commit <sha>]
// Exit 1 when the log has no "gate:graded passed", a required drill line is missing or failed,
// or any duplicate count is above 0; exit 2 on usage errors. It reads files and git only.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Drills a release needs to have passed; the schedule drill is a skip under graded. */
export const REQUIRED_DRILLS = ['kill -9 during pack_delay', 'two workers, 20 runs'];

/** The `[Unreleased]` section's body, without its heading. */
export function unreleased(changelog) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => /^## \[Unreleased\]/.test(l));
  if (start === -1) throw new Error('CHANGELOG.md has no [Unreleased] section');
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

/**
 * Reads a gate log. Returns `{ok, problems, drills}`: `drills` are the drill result lines as the
 * gate printed them (deduplicated, since the gate prints them twice), and `problems` says why a
 * release must wait.
 */
export function checkGateLog(log) {
  const lines = log.split('\n').map((l) => l.trim());
  const problems = [];
  if (!lines.includes('gate:graded passed')) problems.push('the log has no "gate:graded passed"');
  const drills = [...new Set(lines.filter((l) => /^(pass|FAIL|skip) {2}\S/.test(l)))];
  for (const name of REQUIRED_DRILLS) {
    const line = drills.find((l) => l.startsWith(`pass  ${name}:`));
    if (line === undefined) problems.push(`no passing "${name}" drill line`);
  }
  for (const l of drills) {
    if (l.startsWith('FAIL')) problems.push(`failed: ${l.slice(6)}`);
  }
  // Any "duplicates N" anywhere counts, the smoke stage's duplication check included.
  for (const m of log.matchAll(/duplicates:? (\d+)/g)) {
    if (Number(m[1]) > 0) problems.push(`duplicates ${m[1]} in the gate log`);
  }
  // duplication_check.py's own verdict line.
  for (const m of log.matchAll(/FAIL: (\d+) duplicated side effect/g)) {
    problems.push(`duplication check: ${m[1]} duplicated side effect(s)`);
  }
  return { ok: problems.length === 0, problems, drills };
}

export function releaseNotes({ changelog, gateLog, commit }) {
  const gate = checkGateLog(gateLog);
  if (!gate.ok) return { ok: false, problems: gate.problems, text: '' };
  const evidence = gate.drills.filter((l) => !l.startsWith('skip')).map((l) => `- ${l.slice(6)}`);
  const text = [
    `Commit: ${commit}`,
    '',
    unreleased(changelog),
    '',
    '### Gate evidence',
    // The log carries no sha, so this says what was checked, not that it ran on this commit.
    '`pnpm gate:graded` passed in the saved log given to this script:',
    ...evidence,
    '',
  ].join('\n');
  return { ok: true, problems: [], text };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let values;
  try {
    ({ values } = parseArgs({
      options: { 'gate-log': { type: 'string' }, commit: { type: 'string' } },
      strict: true,
    }));
  } catch (err) {
    console.error(`release-notes: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (values['gate-log'] === undefined) {
    console.error('usage: node scripts/release-notes.mjs --gate-log <file> [--commit <sha>]');
    process.exit(2);
  }
  const commit =
    values.commit ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const res = releaseNotes({
    changelog: readFileSync('CHANGELOG.md', 'utf8'),
    gateLog: readFileSync(values['gate-log'], 'utf8'),
    commit,
  });
  if (!res.ok) {
    for (const p of res.problems) console.error(`release-notes: ${p}`);
    console.error('release-notes: no notes written; rerun pnpm gate:graded and save its log');
    process.exit(1);
  }
  process.stdout.write(res.text);
}

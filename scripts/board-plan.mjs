// node scripts/board-plan.mjs <PLAN-v2.md> [--gate <id>] (REQ-576, D-280): turns the v2 plan's
// requirement tables into the GitHub board's issues, as JSON on stdout. Each gate (G7's sub-gates
// count as gates) is one parent issue labelled `gate:<id>`, holding a checklist of its REQs with a
// box ticked for each REQ that docs/traceability.md marks done or manual. `--gate <id>` also lists
// that gate's REQs as issues of their own, labelled by gate and priority, for when the gate starts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// A cell may hold an escaped pipe (`a\\|b`), which is text, not a column break.
const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

/**
 * Gates in plan order, each with its REQ rows. A `### G<n>` or `#### G<n><letter>` heading starts
 * a gate; any other heading inside a gate (an audit sub-table, say) stays in that gate.
 */
export function parsePlan(markdown) {
  const gates = [];
  let gate = null;
  let header = null;
  for (const line of markdown.split('\n')) {
    const head = /^#{2,4} (.*)$/.exec(line);
    if (head) {
      header = null;
      const g = /^(G\d+[a-z]?) (.+)$/.exec(head[1] ?? '');
      if (g && line.startsWith('###')) {
        gate = { id: g[1] ?? '', title: (g[2] ?? '').trim(), reqs: [] };
        gates.push(gate);
      } else if (line.startsWith('## ')) gate = null;
      continue;
    }
    if (gate === null || !line.startsWith('|')) {
      if (!line.startsWith('|')) header = null;
      continue;
    }
    const c = cells(line);
    if (c[0] === 'REQ') {
      header = c;
      continue;
    }
    if (header === null || !/^REQ-\d{3}[a-z]?$/.test(c[0] ?? '')) continue;
    // Headers vary by table ("Title", "Title (from)"), so a column is found by its first word.
    const col = (name) => c[header.findIndex((h) => h.split(' ')[0] === name)] ?? '';
    gate.reqs.push({
      id: c[0],
      title: col('Title'),
      pri: col('Pri'),
      size: col('Size'),
      gr: col('GR') === 'GR',
      deps: col('Depends'),
    });
  }
  // A parent heading like "G7 Brand ..." whose rows all sit under its sub-gates has no REQs itself.
  return gates.filter((g) => g.reqs.length > 0);
}

/** REQ ids that docs/traceability.md marks done or manual. */
export function finishedIds(traceability) {
  return new Set(
    traceability
      .split('\n')
      .filter((l) => /^\| REQ-/.test(l))
      .map(cells)
      .filter((c) => c[10] === 'done' || c[10] === 'manual')
      .map((c) => c[0]),
  );
}

/** An issue title from a plan row: code marks dropped, cut at a word near 100 characters. */
export function shortTitle(text) {
  const plain = text.replace(/`/g, '').split(/[;:]\s/)[0] ?? '';
  if (plain.length <= 100) return plain;
  const cut = plain.slice(0, 100);
  return `${cut.slice(0, cut.lastIndexOf(' '))}...`;
}

const reqLine = (r, done) =>
  `- [${done.has(r.id) ? 'x' : ' '}] ${r.id} ${r.title} (${r.pri}, ${r.size}${r.gr ? ', graded risk' : ''})`;

/** The issues for the board: one parent per gate, plus one per REQ for `gateId` if given. */
export function boardIssues(gates, done, gateId = null) {
  const parents = gates.map((g) => ({
    kind: 'gate',
    gate: g.id,
    title: `${g.id} ${g.title}`,
    labels: [`gate:${g.id}`, 'v2'],
    body: [
      `Gate ${g.id} of the Relay v2 plan. Each REQ below gets its own issue when the gate starts; a box is ticked when \`docs/traceability.md\` marks the REQ done.`,
      '',
      `${String(g.reqs.filter((r) => done.has(r.id)).length)} of ${String(g.reqs.length)} done.`,
      '',
      ...g.reqs.map((r) => reqLine(r, done)),
    ].join('\n'),
  }));
  const target = gateId === null ? null : gates.find((g) => g.id === gateId);
  if (gateId !== null && !target) throw new Error(`no gate ${gateId} in the plan`);
  const reqs = (target?.reqs ?? []).map((r) => ({
    kind: 'req',
    gate: target?.id ?? '',
    id: r.id,
    title: `${r.id} ${shortTitle(r.title)}`,
    labels: [
      `gate:${target?.id ?? ''}`,
      `priority:${r.pri}`,
      ...(r.gr ? ['graded-risk'] : []),
      'v2',
    ],
    state: done.has(r.id) ? 'closed' : 'open',
    body: [
      r.title,
      '',
      `Priority ${r.pri}, size ${r.size}${r.gr ? ', graded risk: needs a cold review and `gate:graded` green' : ''}.`,
      r.deps ? `Depends on: ${r.deps}.` : 'No dependencies.',
      '',
      'Done when its spec section, traceability row and tests are on main (`pnpm docs:check`).',
    ].join('\n'),
  }));
  return [...parents, ...reqs];
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = process.argv[2];
  if (!plan || plan.startsWith('--')) {
    console.error('usage: node scripts/board-plan.mjs <PLAN-v2.md> [--gate <id>]');
    process.exit(2);
  }
  const i = process.argv.indexOf('--gate');
  const gateId = i > 0 ? (process.argv[i + 1] ?? null) : null;
  const gates = parsePlan(readFileSync(plan, 'utf8'));
  const done = finishedIds(readFileSync(join(process.cwd(), 'docs/traceability.md'), 'utf8'));
  console.log(JSON.stringify(boardIssues(gates, done, gateId), null, 2));
}

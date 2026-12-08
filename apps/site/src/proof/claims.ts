// The proof list behind every claim on the landing page and in the README (REQ-594, D-1732).
// claims.json names each claim and the proofs it rests on; a proof is a set of tests (by the REQ
// ids whose traceability rows list them), a measured result from measured.json, or a document.
// The same data renders the site's proof page and docs/proof.md, and lintClaims() says what is
// missing or stale. Node-side only: nothing here ships to the browser.

export interface TestsProof {
  readonly id: string;
  readonly kind: 'tests';
  readonly what: string;
  readonly reqs: readonly string[];
  /** Filled by `pnpm proof:update` from the last run of the files. */
  readonly result: string;
  readonly date: string;
  readonly commit: string;
}
export interface RecordProof {
  readonly id: string;
  readonly kind: 'record';
  readonly what: string;
  readonly result: string;
  readonly date: string;
  readonly commit: string;
  readonly command: string;
  readonly path: string;
}
export interface DocumentProof {
  readonly id: string;
  readonly kind: 'document';
  readonly what: string;
  readonly path: string;
}
export type Proof = TestsProof | RecordProof | DocumentProof;

export interface Claim {
  readonly id: string;
  readonly where: 'site' | 'readme';
  readonly claim: string;
  readonly security: boolean;
  readonly proofs: readonly string[];
}

export interface Measured {
  readonly id: string;
  readonly what: string;
  readonly figure: string;
  readonly status: 'measured' | 'waiting';
  readonly date: string | null;
  readonly commit: string | null;
  readonly command: string;
  readonly source: string;
  readonly source_path: string;
  readonly caveat: string;
}

export interface ClaimsData {
  readonly claims: readonly Claim[];
  readonly proofs: readonly Proof[];
  readonly measured: readonly Measured[];
}

export const THREAT_MODEL = 'docs/architecture/threat-model.md';
export const REPO = 'https://github.com/geopjinfo/relay-capstone';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REQ = /^REQ-\d{3}[a-z]?$/;

const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null ? Object.entries(o).find(([k]) => k === key)?.[1] : undefined;
function str(v: unknown, at: string, pattern?: RegExp): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${at} must be a non-empty string`);
  if (pattern !== undefined && !pattern.test(v)) throw new Error(`${at} is malformed: ${v}`);
  return v;
}
function list(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${at} must be a list`);
  return v;
}
const strs = (v: unknown, at: string, pattern?: RegExp): string[] =>
  list(v, at).map((s, i) => str(s, `${at}[${String(i)}]`, pattern));

function parseProof(p: unknown, at: string): Proof {
  const id = str(field(p, 'id'), `${at}.id`, ID);
  const what = str(field(p, 'what'), `${at}.what`);
  const kind = field(p, 'kind');
  if (kind === 'tests') {
    return {
      id,
      kind,
      what,
      reqs: strs(field(p, 'reqs'), `${at}.reqs`, REQ),
      result: str(field(p, 'result'), `${at}.result`),
      date: str(field(p, 'date'), `${at}.date`, DATE),
      commit: str(field(p, 'commit'), `${at}.commit`, COMMIT),
    };
  }
  if (kind === 'record') {
    return {
      id,
      kind,
      what,
      result: str(field(p, 'result'), `${at}.result`),
      date: str(field(p, 'date'), `${at}.date`, DATE),
      commit: str(field(p, 'commit'), `${at}.commit`, COMMIT),
      command: str(field(p, 'command'), `${at}.command`),
      path: str(field(p, 'path'), `${at}.path`),
    };
  }
  if (kind === 'document') return { id, kind, what, path: str(field(p, 'path'), `${at}.path`) };
  throw new Error(`${at}.kind must be tests, record or document`);
}

function parseMeasured(r: unknown, at: string): Measured {
  const status = field(r, 'status');
  if (status !== 'measured' && status !== 'waiting') throw new Error(`${at}.status`);
  const date = field(r, 'date');
  const commit = field(r, 'commit');
  return {
    id: str(field(r, 'id'), `${at}.id`, ID),
    what: str(field(r, 'what'), `${at}.what`),
    figure: str(field(r, 'figure'), `${at}.figure`),
    status,
    date: date === null ? null : str(date, `${at}.date`, DATE),
    commit: commit === null ? null : str(commit, `${at}.commit`, COMMIT),
    command: str(field(r, 'command'), `${at}.command`),
    source: str(field(r, 'source'), `${at}.source`),
    source_path: str(field(r, 'source_path'), `${at}.source_path`),
    caveat: str(field(r, 'caveat'), `${at}.caveat`),
  };
}

/** claims.json and measured.json as committed, checked field by field. */
export function parseClaimsData(claimsRaw: unknown, measuredRaw: unknown): ClaimsData {
  const claims = list(field(claimsRaw, 'claims'), 'claims').map((c, i): Claim => {
    const at = `claims[${String(i)}]`;
    const where = field(c, 'where');
    if (where !== 'site' && where !== 'readme') throw new Error(`${at}.where`);
    const security = field(c, 'security') ?? false;
    if (typeof security !== 'boolean') throw new Error(`${at}.security`);
    return {
      id: str(field(c, 'id'), `${at}.id`, ID),
      where,
      claim: str(field(c, 'claim'), `${at}.claim`),
      security,
      proofs: strs(field(c, 'proofs'), `${at}.proofs`, ID),
    };
  });
  const proofs = list(field(claimsRaw, 'proofs'), 'proofs').map((p, i) =>
    parseProof(p, `proofs[${String(i)}]`),
  );
  const measured = list(field(measuredRaw, 'results'), 'results').map((r, i) =>
    parseMeasured(r, `results[${String(i)}]`),
  );
  return { claims, proofs, measured };
}

/** Test files per REQ id, from the traceability table's tests column (status done only). */
export function testFilesByReq(traceability: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of traceability.split('\n')) {
    if (!line.startsWith('| REQ-')) continue;
    const cells = line.split('|').map((c) => c.trim());
    // | id | title | priority | area | source | docs | code | levels | tests | manual | status |
    const id = cells[1] ?? '';
    const tests = cells[9] ?? '';
    const status = cells[11] ?? '';
    if (status !== 'done') continue;
    // Browser tests only run under `--mode browser` (ci:local's browser step), so a plain run
    // would skip them; a tests proof names only what one `vitest run` executes.
    const files = tests
      .split(',')
      .map((f) => f.trim())
      .filter((f) => /^[\w./-]+\.test\.tsx?$/.test(f) && !f.includes('.browser.'));
    out.set(id, files);
  }
  return out;
}

export function filesOf(
  proof: TestsProof,
  byReq: ReadonlyMap<string, readonly string[]>,
): string[] {
  return [...new Set(proof.reqs.flatMap((r) => byReq.get(r) ?? []))].sort();
}

/** The date of the newest release heading in CHANGELOG.md, `## [x] - YYYY-MM-DD`. */
export function lastReleaseDate(changelog: string): string | null {
  const m = /^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/m.exec(changelog);
  return m?.[1] ?? null;
}

export const claimsOnPage = (html: string): string[] =>
  [...html.matchAll(/data-claim="([^"]+)"/g)].map((m) => m[1] ?? '');
export const claimsInReadme = (md: string): string[] =>
  [...md.matchAll(/<!-- claim: ([a-z0-9-]+) -->/g)].map((m) => m[1] ?? '');

export const proofAnchor = (claimId: string): string => `claim-${claimId}`;
export const SITE_PROOF_LINK = (claimId: string): string => `/proof.html#${proofAnchor(claimId)}`;
export const README_PROOF_LINK = (claimId: string): string =>
  `docs/proof.md#${proofAnchor(claimId)}`;

interface Dated {
  readonly date: string;
  readonly commit: string;
}

function datedOf(id: string, data: ClaimsData): Dated | null {
  const proof = data.proofs.find((p) => p.id === id);
  if (proof !== undefined) return proof.kind === 'document' ? null : proof;
  const m = data.measured.find((r) => r.id === id);
  return m?.status === 'measured' && m.date !== null && m.commit !== null
    ? { date: m.date, commit: m.commit }
    : null;
}

export interface LintInput {
  readonly data: ClaimsData;
  readonly page: string;
  readonly readme: string;
  readonly traceability: string;
  readonly changelog: string;
  /** Whether a repository path exists (a file, ignoring any #anchor). */
  readonly exists: (path: string) => boolean;
}

/** Every problem with the claims and their proofs; empty when all hold. */
export function lintClaims(input: LintInput): string[] {
  const { data, page, readme } = input;
  const problems: string[] = [];
  const ids = [...data.proofs.map((p) => p.id), ...data.measured.map((r) => r.id)];
  for (const id of new Set(ids)) {
    if (ids.filter((x) => x === id).length > 1) problems.push(`proof id ${id} is used twice`);
  }
  const claimIds = data.claims.map((c) => c.id);
  for (const id of new Set(claimIds)) {
    if (claimIds.filter((x) => x === id).length > 1) problems.push(`claim ${id} is listed twice`);
  }

  const onPage = claimsOnPage(page);
  const inReadme = claimsInReadme(readme);
  for (const c of data.claims) {
    const marked = c.where === 'site' ? onPage : inReadme;
    if (!marked.includes(c.id)) problems.push(`claim ${c.id} is not marked on the ${c.where}`);
    const linked =
      c.where === 'site'
        ? page.includes(`href="${SITE_PROOF_LINK(c.id)}"`)
        : readme.includes(`](${README_PROOF_LINK(c.id)})`);
    if (!linked) problems.push(`claim ${c.id} does not link its proof entry`);
    if (c.where === 'site') {
      // Twenty links all read "Proof" on screen; the label says which claim each one proves.
      const label = `aria-label="Proof: ${c.claim.replace(/\.$/, '').replace(/"/g, '&quot;')}"`;
      const tag = new RegExp(`<a\\s[^>]*data-claim="${c.id}"[^>]*>`).exec(page)?.[0] ?? '';
      if (tag !== '' && !tag.replace(/\s+/g, ' ').includes(label)) {
        problems.push(`claim ${c.id}: its Proof link's label doesn't name the claim`);
      }
    }
  }
  for (const id of onPage)
    if (!data.claims.some((c) => c.id === id && c.where === 'site'))
      problems.push(`the landing page marks claim ${id}, which has no proof entry`);
  for (const id of inReadme)
    if (!data.claims.some((c) => c.id === id && c.where === 'readme'))
      problems.push(`the README marks claim ${id}, which has no proof entry`);

  const release = lastReleaseDate(input.changelog);
  if (release === null) problems.push('CHANGELOG.md names no release, so nothing dates a proof');
  for (const c of data.claims) {
    if (c.proofs.length === 0) problems.push(`claim ${c.id} has no proof`);
    for (const p of c.proofs)
      if (!ids.includes(p)) problems.push(`claim ${c.id} cites ${p}, which is not a proof`);
    const dated = c.proofs.map((p) => datedOf(p, data)).filter((d): d is Dated => d !== null);
    if (dated.length === 0) problems.push(`claim ${c.id} has no proof with a recorded result`);
    // Every dated proof must be fresh: one fresh proof can't carry a stale figure beside it.
    for (const id of c.proofs) {
      const d = datedOf(id, data);
      if (release !== null && d !== null && d.date < release) {
        problems.push(`claim ${c.id}: ${id} is older than the last release (${release})`);
      }
    }
    const citesModel = c.proofs.some((id) => {
      const p = data.proofs.find((x) => x.id === id);
      return p?.kind === 'document' && p.path.startsWith(THREAT_MODEL);
    });
    if (c.security && !citesModel) {
      problems.push(`security claim ${c.id} doesn't cite the threat model`);
    }
  }

  const byReq = testFilesByReq(input.traceability);
  for (const p of data.proofs) {
    if (p.kind === 'tests') {
      const m = /^(\d+) of (\d+) tests passed in (\d+) files$/.exec(p.result);
      if (m === null || m[1] !== m[2] || m[1] === '0') {
        problems.push(`proof ${p.id}: last result is not a full pass (${p.result})`);
      } else if (Number(m[3]) !== filesOf(p, byReq).length) {
        // The files behind it changed since the run: the result no longer covers them.
        problems.push(
          `proof ${p.id}: last run covered ${m[3] ?? '?'} files, it names ${String(filesOf(p, byReq).length)}`,
        );
      }
      for (const r of p.reqs) {
        const files = byReq.get(r);
        if (files === undefined) problems.push(`proof ${p.id}: ${r} is not done in traceability`);
        else if (files.length === 0) problems.push(`proof ${p.id}: ${r} lists no test file`);
      }
      for (const f of filesOf(p, byReq))
        if (!input.exists(f)) problems.push(`proof ${p.id}: ${f} doesn't exist`);
    } else if (!input.exists(p.path.split('#')[0] ?? '')) {
      problems.push(`proof ${p.id}: ${p.path} doesn't exist`);
    }
    if (!data.claims.some((c) => c.proofs.includes(p.id)))
      problems.push(`proof ${p.id} backs no claim`);
  }
  return problems;
}

// Builds the GitHub wiki pages from the repo docs (REQ-578), run at each gate exit:
//   node scripts/wiki-build.mjs --out <dir> [--diff <wiki-clone>] [--repo owner/name]
// The wiki is a reading copy: README sections become pages, RUNBOOK, DEMO and the verification
// report are copied whole, and the Architecture page ends with a map of the SAD's sections.
// Repo-relative links become blob/tree URLs, links between pages stay wiki links. With --diff it
// prints which pages differ from a checkout of the wiki, so the output is read before it's posted.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

/** README H2 sections per wiki page, in order; the first heading is the page's own. */
export const README_PAGES = {
  Setup: ['Setup', 'Console', 'Demo workflows'],
  API: ['API documentation'],
  Architecture: ['Architecture', 'Deployment view'],
  'Design-decisions': ['Design decisions'],
  'Run-state-machine-and-recovery': ['Run state machine', 'Exactly-once recovery approach'],
  'Verification-and-limitations': [
    'Verification',
    'Published proof',
    'Throughput and capacity',
    'Known limitations',
  ],
  Glossary: ['Glossary'],
};
/** README sections that go on Home, after the intro and before the page table. */
const HOME_SECTIONS = ['What it does', 'How a run moves'];
/** README sections that close Home: the repo docs index and the licence. */
const HOME_FOOTER = ['Docs', 'License'];

/** Whole docs copied as a page, their H1 dropped. */
export const DOC_PAGES = {
  'docs/RUNBOOK.md': 'Runbook',
  'docs/DEMO.md': 'Demo',
  'docs/verification-report.md': 'Verification-report',
  'docs/CAPACITY.md': 'Throughput-and-capacity',
};

const TITLES = {
  Setup: ['Setup', 'Install, run, the checks, the console and the seeded demo workflows'],
  API: ['API', 'Routes, auth and a first request'],
  Architecture: [
    'Architecture',
    'Context, containers, deployment and a map of the design document',
  ],
  'Design-decisions': ['Design decisions', 'The decisions that shape the engine'],
  'Run-state-machine-and-recovery': [
    'Run state machine and recovery',
    'Run states, and the exactly-once recovery approach',
  ],
  'Verification-and-limitations': [
    'Verification and limitations',
    "What's been proved, and what Relay doesn't do yet",
  ],
  'Verification-report': ['Verification report', 'Every check and drill with its numbers'],
  'Throughput-and-capacity': [
    'Throughput and capacity',
    'What one deployment sustains, daily capacity and how to size workers',
  ],
  Runbook: ['Runbook', 'What to check and do when something misbehaves'],
  Demo: ['Demo', 'The scripted demo, scene by scene'],
  Glossary: ['Glossary', 'Terms used across the docs'],
};

/** What each SAD section covers. The build fails if the SAD gains or loses a section, so the map can't go stale. */
export const SAD_MAP = {
  1: 'Scope and quality targets',
  2: 'Actors, outside systems and quality attributes',
  3: 'What the pack and the brief fix',
  4: 'api, worker, console, engine, db and clients, and how they talk',
  5: 'Screens, polling, token handling and the CSP',
  6: 'Node catalog, template resolution, the AI node and its repair retry',
  7: 'Tables, keys, indexes and data governance',
  8: 'States and transitions',
  9: 'Trigger, claim, step, approval, cancel and each crash window',
  10: 'SKIP LOCKED claim, leases, fencing and lock order',
  11: 'Auth, webhook secrets, untrusted payloads and model output',
  12: 'Logs, traces and metrics',
  13: 'Env schema, compose and the container baseline',
  14: 'Support triage, NL compiler and Prism-lite',
  15: 'Every dependency, its version and why',
  16: 'Index of the ADRs',
  17: 'Choices still open or decided, each with its D-entry',
  18: "What can go wrong and what's deferred",
};

/** GitHub's heading anchor. */
export const slug = (heading) =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/ /g, '-');

const stripMarkers = (text) =>
  text.replace(/^<!-- doc:[^>]*-->\n/, '').replace(/ ?<!-- v2: [^>]*-->/g, '');

/** H2 sections of a Markdown file, headings inside code fences ignored. */
export function sections(text) {
  const out = new Map([['__intro__', '']]);
  let current = '__intro__';
  let fence = false;
  for (const line of text.split(/(?<=\n)/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && line.startsWith('## ')) {
      current = line.slice(3).trim();
      out.set(current, '');
    } else out.set(current, (out.get(current) ?? '') + line);
  }
  return out;
}

/** README anchor -> the wiki page (and anchor) that now holds it. */
function readmeAnchors() {
  const map = new Map();
  for (const [page, heads] of Object.entries(README_PAGES))
    heads.forEach((h, i) => map.set(slug(h), i === 0 ? page : `${page}#${slug(h)}`));
  for (const h of HOME_SECTIONS) map.set(slug(h), `Home#${slug(h)}`);
  map.set('docs', 'Home#docs-in-the-repo');
  map.set('license', 'Home#license');
  return map;
}

/** Rewrites the links in a doc at `docPath` for the wiki. */
export function rewriteLinks(text, docPath, repo) {
  const blob = `https://github.com/${repo}/blob/main/`;
  const tree = `https://github.com/${repo}/tree/main/`;
  const anchors = readmeAnchors();
  const dir = posix.dirname(docPath);
  const raw = `https://raw.githubusercontent.com/${repo}/main/`;
  // HTML in the README (banner, badges, the stats picture): images load from raw, links as below.
  const html = text.replace(/\b(src|srcset|href)="([^"]+)"/g, (whole, attr, url) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return whole;
    if (attr !== 'href') return `${attr}="${raw}${posix.normalize(posix.join(dir, url))}"`;
    const md = /\(([^)]*)\)$/.exec(rewriteOne('x', url))?.[1] ?? url;
    return `href="${md}"`;
  });
  // Images render from raw; a blob URL would show the GitHub file page instead of the picture.
  const images = html.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt, url) =>
    /^[a-z][a-z0-9+.-]*:/i.test(url)
      ? whole
      : `![${alt}](${raw}${posix.normalize(posix.join(dir, url))})`,
  );
  // A label may hold an image, as in a clickable screenshot: [![alt](src)](href).
  return images.replace(
    /\[((?:[^[\]]|!\[[^\]]*\]\([^)]*\))*)\]\(([^)\s]+)\)/g,
    (whole, label, url) => rewriteOne(label, url, whole),
  );

  function rewriteOne(label, url, whole = `[${label}](${url})`) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return whole;
    if (url.startsWith('#')) {
      if (docPath !== 'README.md') return whole;
      const page = anchors.get(url.slice(1));
      return `[${label}](${page ?? `${blob}README.md${url}`})`;
    }
    const [path = '', frag] = url.split('#');
    const hash = frag ? `#${frag}` : '';
    let target = posix.normalize(posix.join(dir, path));
    if (path.endsWith('/') && !target.endsWith('/')) target += '/';
    if (target === 'README.md' && frag && anchors.has(frag))
      return `[${label}](${anchors.get(frag)})`;
    if (DOC_PAGES[target]) return `[${label}](${DOC_PAGES[target]}${hash})`;
    return `[${label}](${target.endsWith('/') ? tree : blob}${target}${hash})`;
  }
}

/** The SAD map table; throws if SAD_MAP and the SAD's sections disagree. */
export function sadMap(sad, repo) {
  const heads = [...sad.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => ({
    n: Number(m[1]),
    title: m[2] ?? '',
  }));
  const listed = Object.keys(SAD_MAP).map(Number);
  const missing = heads.filter((h) => !listed.includes(h.n)).map((h) => h.n);
  const gone = listed.filter((n) => !heads.some((h) => h.n === n));
  if (missing.length > 0 || gone.length > 0)
    throw new Error(
      `SAD_MAP is out of date: add sections ${missing.join(', ') || 'none'}, drop ${gone.join(', ') || 'none'}`,
    );
  const url = `https://github.com/${repo}/blob/main/docs/architecture/SAD.md`;
  const rows = heads.map(
    (h) =>
      `| [${String(h.n)}. ${h.title}](${url}#${slug(`${String(h.n)}. ${h.title}`)}) | ${SAD_MAP[h.n]} |`,
  );
  return `## Design document map\n\nThe full software architecture document is [SAD.md](${url}). Where to find each topic:\n\n| Section | Covers |\n|---|---|\n${rows.join('\n')}\n`;
}

/** Every page, as name -> Markdown. */
export function buildWiki(root, repo = 'geopjinfo/relay-capstone') {
  const read = (p) => stripMarkers(readFileSync(join(root, p), 'utf8'));
  const readme = sections(read('README.md'));
  const mapped = new Set([
    ...Object.values(README_PAGES).flat(),
    ...HOME_SECTIONS,
    ...HOME_FOOTER,
    '__intro__',
  ]);
  const unmapped = [...readme.keys()].filter((k) => !mapped.has(k));
  if (unmapped.length > 0)
    throw new Error(`README sections with no wiki page: ${unmapped.join(', ')}`);

  const pages = new Map();
  for (const [page, heads] of Object.entries(README_PAGES)) {
    const body = heads
      .map((h, i) => {
        const text = readme.get(h);
        if (text === undefined) throw new Error(`README has no section '${h}'`);
        return (heads.length > 1 && i > 0 ? `## ${h}\n` : '') + text.replace(/^\n+/, '');
      })
      .join('\n');
    pages.set(page, rewriteLinks(body, 'README.md', repo).trimEnd() + '\n');
  }
  pages.set(
    'Architecture',
    `${pages.get('Architecture') ?? ''}\n${sadMap(readFileSync(join(root, 'docs/architecture/SAD.md'), 'utf8'), repo)}`,
  );
  for (const [doc, page] of Object.entries(DOC_PAGES)) {
    const text = read(doc).replace(/^# .*\n\n?/, '');
    pages.set(page, rewriteLinks(text, doc, repo).trimEnd() + '\n');
  }

  const order = [...Object.keys(README_PAGES), ...Object.values(DOC_PAGES)];
  const table = order.map((p) => `| [${TITLES[p]?.[0] ?? p}](${p}) | ${TITLES[p]?.[1] ?? ''} |`);
  const intro = rewriteLinks(readme.get('__intro__') ?? '', 'README.md', repo)
    .replace(/^# .*\n/m, '')
    .trim();
  const section = (h) => rewriteLinks(readme.get(h) ?? '', 'README.md', repo).trim();
  const lead = HOME_SECTIONS.map((h) => `## ${h}\n\n${section(h)}`).join('\n\n');
  pages.set(
    'Home',
    `${intro}\n\n${lead}\n\n## Wiki pages\n\n| Page | What's in it |\n|---|---|\n${table.join('\n')}\n\n## Docs in the repo\n\nThe wiki is a reading copy, rebuilt from main at each gate exit. The repo docs are the source of truth.\n\n${section('Docs')}\n\n## License\n\n${section('License')}\n`,
  );
  pages.set(
    '_Sidebar',
    `**[Home](Home)**\n\n${order.map((p) => `- [${TITLES[p]?.[0] ?? p}](${p})`).join('\n')}\n`,
  );
  return pages;
}

/** Page names whose text differs from a wiki checkout, plus pages only one side has. */
export function diffWiki(pages, wikiDir) {
  const existing = existsSync(wikiDir)
    ? readdirSync(wikiDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => f.slice(0, -3))
    : [];
  const changed = [...pages.keys()].filter(
    (p) => !existing.includes(p) || readFileSync(join(wikiDir, `${p}.md`), 'utf8') !== pages.get(p),
  );
  const extra = existing.filter((p) => !pages.has(p));
  return { changed, extra };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const out = arg('--out');
  if (!out) {
    console.error(
      'usage: node scripts/wiki-build.mjs --out <dir> [--diff <wiki-clone>] [--repo owner/name]',
    );
    process.exit(2);
  }
  const pages = buildWiki(process.cwd(), arg('--repo'));
  mkdirSync(out, { recursive: true });
  for (const [name, text] of pages) writeFileSync(join(out, `${name}.md`), text);
  console.log(`wrote ${String(pages.size)} pages to ${out}`);
  const against = arg('--diff');
  if (against) {
    const { changed, extra } = diffWiki(pages, against);
    console.log(changed.length ? `changed: ${changed.join(', ')}` : 'no page changed');
    if (extra.length)
      console.log(`only in the wiki (delete by hand if meant): ${extra.join(', ')}`);
  }
}

import { CTAS, HIT_PATH, type Cta } from '../plugins/analytics.js';

/*
 * Turns the site's Caddy access log into daily counts (REQ-403). Each line is one JSON record
 * that the analytics Caddyfile has already stripped to time, method, path and status.
 */

export interface DayCounts {
  readonly day: string;
  readonly views: number;
  readonly clicks: Readonly<Record<Cta, number>>;
}

export interface Tally {
  readonly days: readonly DayCounts[];
  /** Lines that weren't an access record of the expected shape; reported, never counted. */
  readonly skipped: number;
}

const PAGES = new Set(['/', '/index.html']);

interface Hit {
  readonly day: string;
  readonly kind: 'view' | Cta;
}

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hit(line: string): Hit | 'ignore' | 'bad' {
  // `docker compose logs` prefixes each line with the service name.
  const start = line.indexOf('{');
  if (start < 0) return line.trim() === '' ? 'ignore' : 'bad';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(start));
  } catch (error) {
    if (error instanceof SyntaxError) return 'bad';
    throw error;
  }
  if (!record(parsed)) return 'bad';
  const { logger, ts, status, request } = parsed;
  // Caddy's start-up and shutdown lines share the stream.
  if (typeof logger !== 'string' || !logger.startsWith('http.log.access')) return 'ignore';
  if (typeof ts !== 'number' || typeof status !== 'number' || !record(request)) return 'bad';
  const { method, uri } = request;
  if (typeof method !== 'string' || typeof uri !== 'string') return 'bad';
  const at = new Date(ts * 1000);
  // A corrupted or foreign line can hold any number; one bad record mustn't stop the count.
  if (!Number.isFinite(ts) || Number.isNaN(at.getTime())) return 'bad';
  const day = at.toISOString().slice(0, 10);
  if (method === 'GET' && status === 200 && PAGES.has(uri)) return { day, kind: 'view' };
  if (method === 'POST' && status === 204 && uri.startsWith(HIT_PATH)) {
    const name = uri.slice(HIT_PATH.length);
    const cta = CTAS.find((c) => c === name);
    // Anyone can post here, so a name the page doesn't use is dropped rather than counted.
    return cta === undefined ? 'ignore' : { day, kind: cta };
  }
  return 'ignore';
}

const zeroClicks = (): Record<Cta, number> => ({
  'nav-docs': 0,
  'nav-source': 0,
  'hero-see-it-run': 0,
  'hero-docs': 0,
});

export function tally(lines: Iterable<string>): Tally {
  const byDay = new Map<string, { views: number; clicks: Record<Cta, number> }>();
  let skipped = 0;
  for (const line of lines) {
    const h = hit(line);
    if (h === 'bad') skipped += 1;
    if (typeof h === 'string') continue;
    const counts = byDay.get(h.day) ?? { views: 0, clicks: zeroClicks() };
    if (h.kind === 'view') counts.views += 1;
    else counts.clicks[h.kind] += 1;
    byDay.set(h.day, counts);
  }
  const days = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, c]) => ({ day, views: c.views, clicks: c.clicks }));
  return { days, skipped };
}

/** A plain table for the terminal: one row per UTC day, then the totals. */
export function render(t: Tally): string {
  const head = ['day', 'views', ...CTAS];
  const rows = t.days.map((d) => [d.day, String(d.views), ...CTAS.map((c) => String(d.clicks[c]))]);
  const total = [
    'total',
    String(t.days.reduce((n, d) => n + d.views, 0)),
    ...CTAS.map((c) => String(t.days.reduce((n, d) => n + d.clicks[c], 0))),
  ];
  const table = [head, ...rows, total];
  const widths = head.map((_, i) => Math.max(...table.map((r) => (r[i] ?? '').length)));
  const lines = table.map((r) => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  '));
  if (t.skipped > 0)
    lines.push(`${String(t.skipped)} line(s) weren't access records and were skipped`);
  return `${lines.join('\n')}\n`;
}

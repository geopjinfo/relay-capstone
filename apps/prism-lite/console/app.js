// The gateway's ops console (REQ-531). Plain browser code under a strict CSP: no framework, no
// inline handlers, and every value from the gateway goes in as text, never as markup.

const DAY_MS = 86_400_000;
const RECENT = 50;

/** The admin token lives in this variable only; a reload asks for it again. */
let token = '';

const byId = (id) => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`ops console: #${id} is missing`);
  return el;
};

/** Micro-dollar strings to dollars without going through a float for the whole part. */
export function dollars(micros) {
  if (micros === null || micros === undefined) return '—';
  const negative = micros.startsWith('-');
  const digits = (negative ? micros.slice(1) : micros).padStart(7, '0');
  const whole = digits.slice(0, -6).replace(/^0+(?=\d)/, '');
  const cents = digits.slice(-6, -4);
  const rest = digits.slice(-4).replace(/0+$/, '');
  return `${negative ? '-' : ''}$${whole}.${cents}${rest}`;
}

export function percent(rate) {
  return rate === null || rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function cell(text, numeric = false) {
  const td = document.createElement('td');
  td.textContent = text;
  if (numeric) td.className = 'num';
  return td;
}

function row(cells) {
  const tr = document.createElement('tr');
  tr.append(...cells);
  return tr;
}

function totals(sums) {
  const items = [
    ['Calls', String(sums.requests)],
    ['Errors', String(sums.errors)],
    ['Cache hit rate', percent(sums.cache_hit_rate)],
    ['Fallbacks', String(sums.fallbacks)],
    ['Cost', dollars(sums.cost_micros)],
  ];
  byId('totals').replaceChildren(
    ...items.map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt');
      dt.textContent = name;
      const dd = document.createElement('dd');
      dd.textContent = value;
      div.append(dt, dd);
      return div;
    }),
  );
}

function usage(view) {
  totals(view.totals);
  byId('keys').replaceChildren(
    ...view.groups.map((g) =>
      row([
        cell(g.group ?? '(no key)'),
        cell(String(g.requests), true),
        cell(String(g.errors), true),
        cell(percent(g.cache_hit_rate), true),
        cell(String(g.fallbacks), true),
        cell(dollars(g.cost_micros), true),
      ]),
    ),
  );
  byId('keys-truncated').hidden = !view.truncated;
}

function recent(page) {
  const body = byId('recent');
  if (page.requests.length === 0) {
    const td = cell('No requests in this window.');
    td.colSpan = 9;
    body.replaceChildren(row([td]));
    return;
  }
  body.replaceChildren(
    ...page.requests.map((r) =>
      row([
        cell(new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 19)),
        cell(r.key_id ?? '—'),
        cell(r.route ?? '—'),
        cell(r.model ?? '—'),
        cell(String(r.status), true),
        cell(r.replayed ? 'replay' : (r.cache ?? (r.cache_hit ? 'hit' : '—'))),
        cell(r.fallback ? 'yes' : 'no'),
        cell(`${String(r.latency_ms)} ms`, true),
        cell(dollars(r.cost_micros), true),
      ]),
    ),
  );
}

class Refused extends Error {}

async function admin(path, query) {
  const res = await fetch(`${path}?${new URLSearchParams(query).toString()}`, {
    headers: { authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (res.status === 401) throw new Refused('The gateway refused that admin token.');
  if (!res.ok) {
    // A proxy's error page isn't JSON, so fall back to the status rather than a parse error.
    const body = await res.json().catch(() => null);
    throw new Error(body?.error?.message ?? `The gateway answered ${String(res.status)}.`);
  }
  return res.json();
}

/** Bumped by each load, so a slower earlier answer never overwrites a newer one. */
let latest = 0;

export async function load() {
  const status = byId('status');
  const error = byId('error');
  const days = Number(byId('window').value);
  const to = new Date();
  const from = new Date(to.getTime() - days * DAY_MS);
  const span = { from: from.toISOString(), to: to.toISOString() };
  const mine = ++latest;
  error.textContent = '';
  status.textContent = 'Loading…';
  const [view, page] = await Promise.allSettled([
    admin('/admin/usage', { ...span, group_by: 'key' }),
    admin('/admin/requests', { ...span, limit: String(RECENT) }),
  ]);
  if (mine !== latest) return;
  const failures = [view, page].filter((r) => r.status === 'rejected').map((r) => r.reason);
  if (failures.length === 0 && view.status === 'fulfilled' && page.status === 'fulfilled') {
    usage(view.value);
    recent(page.value);
    byId('report').hidden = false;
    status.textContent = `Showing ${span.from} to ${span.to}.`;
    return;
  }
  // A refused token wins over any other failure, so a bad token is never kept.
  const err = failures.find((f) => f instanceof Refused) ?? failures[0];
  status.textContent = '';
  error.textContent = err instanceof Error ? err.message : String(err);
  if (err instanceof Refused) {
    token = '';
    byId('report').hidden = true;
    byId('token').focus();
  }
}

byId('unlock').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = byId('token');
  const typed = input.value.trim();
  if (typed !== '') token = typed;
  // Clear the field so the token isn't left sitting in the page.
  input.value = '';
  if (token === '') {
    byId('error').textContent = 'Enter the admin token.';
    return;
  }
  void load();
});

// REQ-652: the pure half of `pnpm demo:history`: which finished runs to copy, and when each
// copy started and ended. Deterministic for a seed, so a rebuilt demo looks the same.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** mulberry32: small, seedable, good enough to scatter demo runs. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Office hours carry most runs; nights keep a trickle from webhooks.
const HOUR_WEIGHT = [1, 1, 1, 1, 1, 2, 3, 5, 8, 10, 11, 11, 10, 10, 11, 10, 9, 7, 5, 4, 3, 2, 2, 1];
const STATUS_WEIGHT = { succeeded: 92, failed: 5, cancelled: 3 };

function pick(random, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = random() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r < 0) return i;
  }
  return weights.length - 1;
}

/** A run id in the console's usual shape, from the generator. */
export function runId(random) {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join('');
  return `run_${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/**
 * Plans `count` copies of the given finished runs over the `days` before `now`. Each template
 * is `{id, workflow_id, status, duration_ms}`; a status with no template is never planned.
 * Weekdays get twice the runs of a weekend day. Copies end before `now`, newest last.
 */
export function planHistory({ templates, now, days = 30, count = 300, seed = 2026 }) {
  const byStatus = new Map();
  for (const t of templates) {
    if (!(t.status in STATUS_WEIGHT)) continue;
    const list = byStatus.get(t.status) ?? [];
    list.push(t);
    byStatus.set(t.status, list);
  }
  const statuses = [...byStatus.keys()];
  if (statuses.length === 0) return [];
  const random = rng(seed);
  const start = now - days * DAY;
  const dayWeights = Array.from({ length: days }, (_, d) => {
    const weekday = new Date(start + d * DAY).getUTCDay();
    return weekday === 0 || weekday === 6 ? 1 : 2;
  });
  const plan = [];
  for (let i = 0; i < count; i++) {
    const status =
      statuses[
        pick(
          random,
          statuses.map((s) => STATUS_WEIGHT[s]),
        )
      ];
    const pool = byStatus.get(status);
    const template = pool[Math.floor(random() * pool.length)];
    const day = pick(random, dayWeights);
    const hour = pick(random, HOUR_WEIGHT);
    const created = Math.floor(start + day * DAY + hour * HOUR + random() * HOUR);
    // A short queue wait, then the template's own duration give or take a fifth.
    const startedAt = created + Math.floor(50 + random() * 900);
    const duration = Math.max(1, Math.round(template.duration_ms * (0.8 + random() * 0.4)));
    const finished = startedAt + duration;
    if (finished >= now) continue;
    plan.push({
      template: template.id,
      id: runId(random),
      created_at: new Date(created).toISOString(),
      started_at: new Date(startedAt).toISOString(),
      finished_at: new Date(finished).toISOString(),
    });
  }
  return plan.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

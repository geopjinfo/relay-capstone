// Pure helpers for scripts/takeover-drill.mjs (REQ-575), so the arithmetic is unit tested.

/** Parses "20000:5000,10000:2500" into lease/heartbeat pairs, refusing what the worker refuses. */
export function parseArms(text) {
  return text.split(',').map((pair) => {
    const match = /^(\d+):(\d+)$/.exec(pair.trim());
    if (!match) throw new Error(`arm "${pair}" is not lease_ms:heartbeat_ms`);
    const leaseMs = Number(match[1]);
    const heartbeatMs = Number(match[2]);
    if (leaseMs < 1_000) throw new Error(`arm "${pair}": the lease must be at least 1000 ms`);
    // The worker's own config check: a heartbeat must land at least twice per lease.
    if (heartbeatMs >= leaseMs / 2)
      throw new Error(`arm "${pair}": the heartbeat must be below half the lease`);
    return { leaseMs, heartbeatMs };
  });
}

/** Nearest-rank percentile of a non-empty list of numbers. */
export function percentile(values, p) {
  if (values.length === 0) throw new Error('no values');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

/**
 * One arm's takeover summary. Each trial is the time from the kill to the dead worker's run
 * holding a new lease, plus how much of the old lease was left when the kill landed.
 */
export function summarize(trials) {
  const takeover = trials.map((t) => t.takeoverMs);
  // What the lease costs beyond its own remaining time: the next poll and the claim itself.
  const overhead = trials.map((t) => t.takeoverMs - Math.max(0, t.leftMs));
  return {
    trials: trials.length,
    p50Ms: percentile(takeover, 50),
    maxMs: Math.max(...takeover),
    overheadMaxMs: Math.max(...overhead),
  };
}

/**
 * Reclaims of runs whose worker was alive, split by cause. With no kill, a reclaim is either a
 * database-failure hand-back (REQ-646), which the worker logs, or a lease that lapsed under a
 * live worker: the false reclaim a shorter lease risks.
 */
export function reclaimsOf(rows, warnings) {
  const total = rows.reduce((sum, row) => sum + row.reclaim_count, 0);
  const handedBack = warnings['run released after a database failure'] ?? 0;
  return { total, handedBack, leaseLapsed: Math.max(0, total - handedBack) };
}

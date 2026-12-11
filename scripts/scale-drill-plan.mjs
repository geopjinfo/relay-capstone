import { createHash } from 'node:crypto';

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort(compare)
      .map((key) => [key, canonical(value[key])]),
  );
}

/** runIds lists the API-generated IDs in seed input order. Relay keys are run_id:step_seq. */
export function ledgerHash(entries, runIds) {
  const positions = new Map(runIds.map((id, index) => [id, index]));
  const effects = new Map();
  for (const entry of entries) {
    if (entry.replayed || entry.status < 200 || entry.status >= 300) continue;
    const match = /^([^:]+):([1-9]\d*)$/.exec(entry.idempotency_key ?? '');
    const position = match && positions.get(match[1]);
    if (position === null || position === undefined) {
      throw new Error(`unexpected idempotency key: ${entry.idempotency_key}`);
    }
    const key = `${position}:${match[2]}`;
    if (effects.has(key)) throw new Error(`duplicate executed idempotency key: ${key}`);
    // The pack records timestamps and arrival sequence on the envelope. Generated notification
    // IDs live in the response, and this workload never feeds those responses into later calls.
    effects.set(key, {
      action: entry.action,
      payload: canonical(entry.payload),
      status: entry.status,
    });
  }
  const sorted = [...effects.entries()].sort(([a], [b]) => compare(a, b));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

/** Settles once per response: a socket error or a close before 'end' must not leave it pending. */
export function collectResponse(res) {
  return new Promise((resolve, reject) => {
    let text = '';
    let ended = false;
    res.setEncoding('utf8');
    res.on('data', (chunk) => (text += chunk));
    res.on('error', reject);
    res.on('end', () => {
      ended = true;
      if (res.complete === false) reject(new Error('response ended incomplete'));
      else resolve({ status: res.statusCode ?? 0, text });
    });
    res.on('close', () => {
      if (!ended) reject(new Error('response closed before the body ended'));
    });
  });
}

/** Runs whose lease the stopped worker held when it died; none means the kill hit no lease. */
export function killExpectation(rows, hostname) {
  const reclaimed = rows
    .filter(
      ({ state, lease_owner }) => state === 'leased' && lease_owner?.startsWith(`${hostname}:`),
    )
    .map(({ run_id }) => run_id);
  return { missedInjection: reclaimed.length === 0, reclaimed };
}

/** The files compose would use on its own; passing any -f turns off its automatic override file. */
export function activeComposeFiles(env, exists) {
  if (env.COMPOSE_FILE) {
    const separator = env.COMPOSE_PATH_SEPARATOR || (process.platform === 'win32' ? ';' : ':');
    return env.COMPOSE_FILE.split(separator).filter(Boolean);
  }
  return exists('compose.override.yaml')
    ? ['compose.yaml', 'compose.override.yaml']
    : ['compose.yaml'];
}

/** Time a subprocess may still take: 0 once the deadline has passed, never above the cap. */
export const remainingMs = (deadline, now, capMs) => Math.max(0, Math.min(capMs, deadline - now));

export const withOverride = (files, overlay) => [...files, overlay];

export const composeFlags = (files) => files.flatMap((file) => ['-f', file]);

export function scaleSchedule(seed, runs) {
  let state = seed;
  const pick = (size) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  const killRuns = 8 + pick(Math.min(4, runs - 18));
  return { killRuns, killIndex: pick(3), drainIndex: pick(10) };
}

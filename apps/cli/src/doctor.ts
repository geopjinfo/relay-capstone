import type { RelayClient } from '@relay/sdk';
import { apiFailure, EXIT, type ExitCode } from './common.js';

interface Out {
  readonly out: (line: string) => void;
}

const MARK: Readonly<Record<string, string>> = {
  ok: 'ok  ',
  warn: 'warn',
  fail: 'FAIL',
  off: 'off ',
};

/**
 * `relay doctor` (REQ-375): System health, one line a check. A warning still exits 0, since a
 * rolling deploy warns by design; `--strict` makes it fail, for a deploy pipeline's last step.
 */
export async function doctor(
  client: RelayClient,
  io: Out,
  opts: { readonly strict: boolean; readonly json: boolean },
): Promise<ExitCode> {
  const res = await client.GET('/ops/health');
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  const health = res.data;
  if (opts.json) {
    io.out(JSON.stringify(health, null, 2));
  } else {
    for (const c of health.checks)
      io.out(`${MARK[c.status] ?? c.status} ${c.name.padEnd(10)} ${c.summary}`);
    io.out(`${health.status} at ${health.checked_at}`);
  }
  if (health.status === 'fail') return EXIT.failed;
  if (health.status === 'warn' && opts.strict) return EXIT.failed;
  return EXIT.ok;
}

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { KillClock } from './gate.js';

/**
 * The last kill's time in a file on the gate's volume. Written to a side file and renamed, so a
 * crash mid-write leaves the old time rather than half a number.
 */
export function fileKillClock(path: string): KillClock {
  return {
    read() {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
        throw err;
      }
      const at = Number(text.trim());
      // Unreadable means unknown: treat it as a kill just now rather than as no kill at all.
      return Number.isSafeInteger(at) && at > 0 ? at : Date.now();
    },
    write(at) {
      const side = `${path}.next`;
      writeFileSync(side, String(at), { mode: 0o600 });
      renameSync(side, path);
    },
  };
}

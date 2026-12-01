import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// REQ-272 (D-405): the point-in-time recovery script, with a stub `docker`. The real recovery
// (base backup, WAL archive, restore to a chosen second, throwaway drill) is the RUNBOOK drill;
// these pin what the script does before and around Docker: the key checks, encryption at rest,
// which files it ships, and that a restore checks everything before it drops the database.

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const SCRIPT = join(repo, 'scripts/db-pitr.sh');
const MARKER = 'PLAINTEXT-MARKER-relay';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** A passphrase file; mode 0600 unless told otherwise. */
function keyFile(mode = 0o600): string {
  const file = join(temp('relay-pitr-key-'), 'key');
  writeFileSync(file, randomBytes(32).toString('base64'));
  chmodSync(file, mode);
  return file;
}

/**
 * A stub `docker` on PATH that logs each call. `pg_basebackup` prints BASE_BYTES of data with a
 * marker in it, `ls /wal` prints WAL_NAMES, `cat /wal/<f>` prints the name with the marker, and
 * every other call reads its stdin and exits 0.
 */
function run(args: string[], env: Record<string, string> = {}) {
  const bin = temp('relay-pitr-stub-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
echo "docker $*" >> "${log}"
case "$*" in
  *pg_basebackup*) printf '${MARKER}'; head -c "\${BASE_BYTES:-200000}" /dev/urandom ;;
  *"ls /wal"*) printf '%s\\n' \${WAL_NAMES:-} ;;
  *"cat /wal/"*) printf '${MARKER} %s' "\${@: -1}" ;;
  *"config --images"*) echo postgres:16-alpine ;;
  *) cat > /dev/null ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: temp('relay-pitr-cwd-'),
    encoding: 'utf8',
    input: '',
    env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, ...env },
  });
  return {
    code: r.status,
    out: `${r.stdout}${r.stderr}`,
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  };
}

describe('db:pitr (REQ-272)', () => {
  it('REQ-272: refuses to run without a private passphrase file, and touches nothing', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const none = run(['base', dir], { RELAY_BACKUP_KEY_FILE: '' });
    expect(none.code).toBe(1);
    expect(none.out).toContain('set RELAY_BACKUP_KEY_FILE');
    const open = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(0o644) });
    expect(open.code).toBe(1);
    expect(open.out).toContain('chmod 600');
    for (const r of [none, open]) expect(r.calls).toEqual([]);
  });

  it('REQ-272: refuses a --to that is not a timestamp, and a restore without --yes', () => {
    const key = { RELAY_BACKUP_KEY_FILE: keyFile() };
    const dir = temp('relay-pitr-set-');
    const bad = run(['drill', dir, '--to', "now'; DROP TABLE runs; --"], key);
    expect(bad.code).toBe(2);
    expect(bad.out).toContain('--to must be a timestamp');
    const unconfirmed = run(['restore', dir], key);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.out).toContain('rerun with --yes');
    for (const r of [bad, unconfirmed]) expect(r.calls).toEqual([]);
  });

  it('REQ-272: a base backup and its WAL are encrypted at rest, private, and shipped once', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = {
      RELAY_BACKUP_KEY_FILE: key,
      WAL_NAMES:
        '000000010000000000000001 000000010000000000000001.00000028.backup 00000002.history ' +
        'archive_status ../../etc/passwd 000000010000000000000002.tmp',
    };
    const r = run(['base', dir], env);
    expect(r.code, r.out).toBe(0);
    expect(r.calls[0]).toBe(
      'docker compose exec -T postgres pg_basebackup -U relay -D - -Ft -X fetch -c fast',
    );
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(3);
    expect(files[0]).toMatch(/^base-\d{8}T\d{6}Z\.sha256\.enc$/);
    expect(files[1]).toMatch(/^base-\d{8}T\d{6}Z\.tar\.enc$/);
    expect(files[2]).toBe('wal');
    // Only segments, backup labels and timeline history files; never a path or a temp file.
    expect(readdirSync(join(dir, 'wal')).sort()).toEqual([
      '000000010000000000000001.00000028.backup.enc',
      '000000010000000000000001.enc',
      '00000002.history.enc',
    ]);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of [join(dir, files[1] ?? ''), join(dir, 'wal', '00000002.history.enc')]) {
      expect(statSync(f).mode & 0o777).toBe(0o600);
      expect(readFileSync(f).includes(MARKER)).toBe(false);
      expect(readFileSync(f).subarray(0, 8).toString()).toBe('Salted__');
    }
    // A second pass ships only what is new.
    const again = run(['wal', dir], env);
    expect(again.out).toContain('0 new WAL file(s)');
    expect(again.calls.filter((c) => c.includes('cat /wal/'))).toEqual([]);
  });

  it('REQ-272: a base that writes almost nothing fails and leaves no backup behind', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const r = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(), BASE_BYTES: '0' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('pg_basebackup wrote nothing usable');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('REQ-272: a restore checks the backup before it drops anything, and refuses a damaged one', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key }).code).toBe(0);
    const base = readdirSync(dir).find((f) => f.endsWith('.tar.enc')) ?? '';
    const ok = run(['restore', dir, '--yes'], { RELAY_BACKUP_KEY_FILE: key });
    expect(ok.code, ok.out).toBe(0);
    // The recovery shell is one multi-line argument, so keep only each call's first line.
    const calls = ok.calls.filter((c) => c.startsWith('docker '));
    expect(calls.map((c) => c.split(' -e ')[0])).toEqual([
      'docker compose down -v',
      'docker compose run --rm --no-deps -T',
      'docker compose up -d --wait',
    ]);
    // One flipped byte in the stored base: refused before docker is called at all.
    const file = join(dir, base);
    const bytes = readFileSync(file);
    bytes[bytes.length - 100] = (bytes[bytes.length - 100] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const bad = run(['restore', dir, '--yes'], { RELAY_BACKUP_KEY_FILE: key });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("doesn't match its checksum");
    expect(bad.calls).toEqual([]);
    // The wrong passphrase is refused the same way.
    const wrong = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: keyFile() });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain('wrong RELAY_BACKUP_KEY_FILE');
    expect(wrong.calls).toEqual([]);
  });

  it('REQ-272: --to picks the newest base taken before the target, and a drill never touches the live stack', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key }).code).toBe(0);
    const made = readdirSync(dir).filter((f) => f.startsWith('base-'));
    // Pretend the base was taken at 09:00 and another at 11:00 on the same day.
    for (const f of made) {
      const early = f.replace(/^base-\d{8}T\d{6}Z/, 'base-20261201T090000Z');
      const late = f.replace(/^base-\d{8}T\d{6}Z/, 'base-20261201T110000Z');
      writeFileSync(join(dir, early), readFileSync(join(dir, f)));
      writeFileSync(join(dir, late), readFileSync(join(dir, f)));
      rmSync(join(dir, f));
    }
    const at10 = run(['drill', dir, '--to', '2026-12-01 10:00:00+00'], {
      RELAY_BACKUP_KEY_FILE: key,
    });
    expect(at10.code, at10.out).toBe(0);
    expect(at10.out).toContain('using base-20261201T090000Z');
    expect(at10.calls.some((c) => c.startsWith('docker compose down'))).toBe(false);
    expect(at10.calls.some((c) => c.startsWith('docker run --rm -i -e TO=2026-12-01'))).toBe(true);
    const before = run(['drill', dir, '--to', '2026-12-01 08:00:00+00'], {
      RELAY_BACKUP_KEY_FILE: key,
    });
    expect(before.code).toBe(1);
    expect(before.out).toContain('no base backup');
  });
});

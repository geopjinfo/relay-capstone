import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// REQ-272 (D-405): the point-in-time recovery script, with a stub `docker`. The real recovery
// (base backup, WAL archive, restore to a chosen second, throwaway drill, rollback) is the drill
// in EXPERIMENTS.md E-014; these pin what the script does before and around Docker: the key
// checks, encryption at rest, which files it ships, and that nothing live changes until a
// recovery has promoted.

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const SCRIPT = join(repo, 'scripts/db-pitr.sh');
const MARKER = 'PLAINTEXT-MARKER-relay';
const SEG = (n: number) => `00000001000000000000000${n.toString(16).toUpperCase()}`;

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
function keyFile(mode = 0o600, text = randomBytes(32).toString('base64')): string {
  const file = join(temp('relay-pitr-key-'), 'key');
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}

/**
 * A stub `docker` on PATH that logs each call. `pg_basebackup` prints a tar holding a
 * backup_label that starts at segment 2 and BASE_BYTES of data with a marker; `ls /wal` prints
 * WAL_NAMES; `cat /wal/<f>` prints the name with the marker and WAL_SALT, and `sha256sum` sums the
 * same; `test -d /wal` fails when NO_WAL is set; `docker run` (the recovery) fails when
 * RECOVERY_FAILS is set. LIVE makes Postgres answer, with api and worker running; PG_DOWN fails
 * every `exec`; ARCHIVER_STUCK fails `test -f /wal/...`; SWAP_FAILS=1 or 2 fails the copy aside or
 * the copy in; UP_FAILS fails `up --wait`. Every other call reads its stdin and exits 0.
 */
function run(args: string[], env: Record<string, string> = {}) {
  const bin = temp('relay-pitr-stub-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env bash
echo "docker $*" | head -1 >> "${log}"
if [[ -n "\${PG_DOWN:-}" && ! -e "${bin}/up" && "$*" == *"exec -T postgres"* ]]; then exit 1; fi
case "$*" in
  *pg_basebackup*)
    t=$(mktemp -d)
    printf 'START WAL LOCATION: 0/2000028 (file ${SEG(2)})\\n' > "$t/backup_label"
    { printf '${MARKER}'; head -c "\${BASE_BYTES:-200000}" /dev/urandom; } > "$t/data"
    if [[ "\${BASE_BYTES:-}" == 0 ]]; then tar cf - -C "$t" --files-from /dev/null; else tar cf - -C "$t" backup_label data; fi
    rm -rf "$t" ;;
  *"test -d /wal"*) [[ -z "\${NO_WAL:-}" ]] || exit 1 ;;
  *"ls /wal"*) printf '%s\\n' \${WAL_NAMES:-} ;;
  *"cat /wal/"*) printf '${MARKER} %s%s' "\${@: -1}" "\${WAL_SALT:-}" ;;
  *"sha256sum /wal/"*) printf '${MARKER} %s' "\${@: -1}" | sha256sum ;;
  *"SELECT 1"*) [[ -z "\${LIVE:-}" ]] || echo 1 ;;
  *pg_switch_wal*) echo ${SEG(4)} ;;
  *"ps --services"*) [[ -z "\${LIVE:-}" ]] || printf 'api\\nworker\\npostgres\\n' ;;
  *"test -f /wal/"*) [[ -z "\${ARCHIVER_STUCK:-}" ]] || exit 1 ;;
  *":/old --entrypoint"*) [[ "\${SWAP_FAILS:-}" != 1 ]] || exit 1 ;;
  *":/new --entrypoint"*) [[ "\${SWAP_FAILS:-}" != 2 ]] || exit 1 ;;
  *"up -d --wait"*) [[ -z "\${UP_FAILS:-}" ]] || exit 1; touch "${bin}/up" ;;
  *"config --images postgres"*) echo pgvector/pgvector:0.8.7-pg16 ;;
  *"INSERT INTO backup_records"*) [[ -z "\${RECORD_FAILS:-}" ]] || exit 1 ;;
  "run --rm -i"*) cat > /dev/null; [[ -z "\${RECOVERY_FAILS:-}" ]] || exit 1 ;;
  *) cat > /dev/null ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const tmp = temp('relay-pitr-tmp-');
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: temp('relay-pitr-cwd-'),
    encoding: 'utf8',
    // /dev/null, not an empty pipe: in a sandbox that blocks socket shutdown, Node's stdin pipe
    // never reaches EOF and the stub docker's `cat` waits forever.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, TMPDIR: tmp, ...env },
  });
  return {
    code: r.status,
    out: `${r.stdout}${r.stderr}`,
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    // Decrypted files the run left behind in its TMPDIR: there must never be any.
    leftovers: readdirSync(tmp),
  };
}

/** The files a backup directory holds, without the lock file. */
const files = (dir: string) => readdirSync(dir).filter((f) => f !== '.lock');

describe('db:pitr (REQ-272)', () => {
  it('REQ-272 REQ-276: refuses to run without a private, random passphrase file, and touches nothing', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const none = run(['base', dir], { RELAY_BACKUP_KEY_FILE: '' });
    expect(none.code).toBe(1);
    expect(none.out).toContain('set RELAY_BACKUP_KEY_FILE');
    const open = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(0o644) });
    expect(open.code).toBe(1);
    expect(open.out).toContain('chmod 600');
    // REQ-276: a typed phrase is too weak for the key derivation's iteration count.
    const short = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(0o600, 'correct horse\n') });
    expect(short.code).toBe(1);
    expect(short.out).toContain('at least 32 characters');
    for (const r of [none, open, short]) expect(r.calls).toEqual([]);
    // Reading an older set made with a shorter passphrase only warns.
    const read = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: keyFile(0o600, 'correct horse\n') });
    expect(read.out).toContain('warning: RELAY_BACKUP_KEY_FILE must hold');
    expect(read.out).toContain('no base backup');
  });

  it('REQ-272: refuses a --to that is not a timestamp with a zone, and a restore without --yes', () => {
    const key = { RELAY_BACKUP_KEY_FILE: keyFile() };
    const dir = temp('relay-pitr-set-');
    for (const to of ["now'; DROP TABLE runs; --", '2026-12-01 10:00:00']) {
      const bad = run(['drill', dir, '--to', to], key);
      expect(bad.code).toBe(2);
      expect(bad.out).toContain('--to must be a timestamp with a zone');
      expect(bad.calls).toEqual([]);
    }
    const unconfirmed = run(['restore', dir], key);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.out).toContain('rerun with --yes');
    expect(unconfirmed.calls).toEqual([]);
  });

  it('REQ-272: a base backup and its WAL are encrypted at rest, private, shipped once, then removed from the archive', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = {
      RELAY_BACKUP_KEY_FILE: key,
      WAL_NAMES: `${SEG(2)} ${SEG(2)}.00000028.backup 00000002.history archive_status ../../etc/passwd ${SEG(3)}.tmp`,
    };
    const r = run(['base', dir], env);
    expect(r.code, r.out).toBe(0);
    expect(r.calls[0]).toBe(
      'docker compose exec -T postgres pg_basebackup -U relay -D - -Ft -X fetch -c fast',
    );
    // REQ-433: the base is recorded for System health with its encrypted size.
    expect(r.calls[1]).toMatch(
      /^docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -qc INSERT INTO backup_records \(kind, bytes\) VALUES \('pitr_base', \d+\)$/,
    );
    const set = files(dir).sort();
    expect(set).toHaveLength(3);
    expect(set[0]).toMatch(/^base-\d{8}T\d{6}Z\.sha256\.enc$/);
    expect(set[1]).toMatch(/^base-\d{8}T\d{6}Z\.tar\.enc$/);
    expect(set[2]).toBe('wal');
    // Only segments, backup labels and timeline history files; never a path or a temp file.
    expect(readdirSync(join(dir, 'wal')).sort()).toEqual([
      `${SEG(2)}.00000028.backup.enc`,
      `${SEG(2)}.enc`,
      '00000002.history.enc',
    ]);
    expect(r.calls.filter((c) => c.includes('rm -f /wal/')).sort()).toEqual(
      [SEG(2), `${SEG(2)}.00000028.backup`, '00000002.history']
        .map((f) => `docker compose exec -T postgres rm -f /wal/${f}`)
        .sort(),
    );
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of [join(dir, set[1] ?? ''), join(dir, 'wal', '00000002.history.enc')]) {
      expect(statSync(f).mode & 0o777).toBe(0o600);
      expect(readFileSync(f).includes(MARKER)).toBe(false);
      expect(readFileSync(f).subarray(0, 8).toString()).toBe('Salted__');
    }
    expect(r.leftovers).toEqual([]);
    // A second pass ships only what is new.
    const again = run(['wal', dir], env);
    expect(again.out).toContain('0 new WAL file(s)');
    expect(again.calls.filter((c) => c.includes('cat /wal/'))).toEqual([]);
  });

  it('REQ-433: a base whose record fails only warns, and the base is kept', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const r = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(), RECORD_FAILS: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("couldn't record the base for System health");
    expect(files(dir).filter((f) => f.endsWith('.tar.enc'))).toHaveLength(1);
  });

  it('REQ-272: a base that writes nothing usable fails and leaves no backup behind', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const r = run(['base', dir], { RELAY_BACKUP_KEY_FILE: keyFile(), BASE_BYTES: '0' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('pg_basebackup wrote nothing usable');
    expect(files(dir)).toEqual([]);
  });

  it('REQ-272: without the overlay a base still works, but shipping WAL says why it cannot', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = { RELAY_BACKUP_KEY_FILE: keyFile(), NO_WAL: '1' };
    const base = run(['base', dir], env);
    expect(base.code, base.out).toBe(0);
    expect(base.out).toContain('compose.pitr.yaml not in use');
    const wal = run(['wal', dir], env);
    expect(wal.code).toBe(1);
    expect(wal.out).toContain('is compose.pitr.yaml in use?');
  });

  it('REQ-272: a restore recovers into a new volume first, and changes nothing live if recovery fails', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key }).code).toBe(0);
    const failed = run(['restore', dir, '--yes'], {
      RELAY_BACKUP_KEY_FILE: key,
      RECOVERY_FAILS: '1',
    });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('recovery failed; nothing live was changed');
    for (const live of ['docker compose stop', 'docker compose down', 'docker compose run']) {
      expect(failed.calls.some((c) => c.startsWith(live))).toBe(false);
    }
    expect(failed.calls.some((c) => c.startsWith('docker volume rm -f relay-pitr-new-'))).toBe(
      true,
    );
    expect(failed.leftovers).toEqual([]);

    const ok = run(['restore', dir, '--yes'], { RELAY_BACKUP_KEY_FILE: key });
    expect(ok.code, ok.out).toBe(0);
    const order = ok.calls
      .map((c) => c.split(' -e ')[0]?.split(' -v ')[0] ?? '')
      .filter(
        (c) =>
          /^docker (run|compose (stop|run|up|down)|volume create)/.test(c) ||
          c === 'docker compose exec -T postgres psql -U relay -d relay',
      );
    expect(order.slice(0, 8)).toEqual([
      'docker run --rm -i',
      'docker compose stop',
      expect.stringMatching(/^docker volume create relay-pitr-old-/),
      'docker compose run --rm --no-deps -T',
      'docker compose run --rm --no-deps -T',
      'docker compose up -d --wait postgres',
      'docker compose exec -T postgres psql -U relay -d relay',
      'docker compose up -d --wait',
    ]);
    // The old data is kept, the WAL archive is never dropped, and a new base starts the timeline.
    expect(ok.calls.some((c) => c.includes('down -v'))).toBe(false);
    const postgresUp = ok.calls.findIndex((c) => c === 'docker compose up -d --wait postgres');
    const defaults = ok.calls.findIndex(
      (c, index) =>
        index > postgresUp &&
        c === 'docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q',
    );
    const stackUp = ok.calls.findIndex(
      (c, index) => index > defaults && c === 'docker compose up -d --wait',
    );
    expect(postgresUp).toBeGreaterThan(-1);
    expect(defaults).toBeGreaterThan(postgresUp);
    expect(stackUp).toBeGreaterThan(defaults);
    expect(readFileSync(SCRIPT, 'utf8')).toContain('relay_db_role_defaults_sql');
    expect(ok.out).toMatch(/previous data kept in volume relay-pitr-old-/);
    expect(files(dir).filter((f) => f.endsWith('.tar.enc'))).toHaveLength(2);
    expect(ok.leftovers).toEqual([]);
  });

  it('REQ-272: a damaged base, a missing checksum or the wrong key is refused before docker runs', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' }).code).toBe(0);
    const base = files(dir).find((f) => f.endsWith('.tar.enc')) ?? '';
    const file = join(dir, base);
    const bytes = readFileSync(file);
    bytes[bytes.length - 100] = (bytes[bytes.length - 100] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const bad = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: key });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("doesn't match its checksum");
    const wrong = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: keyFile() });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain('wrong RELAY_BACKUP_KEY_FILE');
    rmSync(join(dir, base.replace('.tar.enc', '.sha256.enc')));
    const unsummed = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: key });
    expect(unsummed.code).toBe(1);
    expect(unsummed.out).toContain('has no checksum file');
    for (const r of [bad, wrong, unsummed]) {
      expect(r.calls).toEqual([]);
      expect(r.leftovers).toEqual([]);
    }
  });

  it('REQ-272: a gap in the WAL after the base stops a recovery to the latest point', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = { RELAY_BACKUP_KEY_FILE: key, WAL_NAMES: `${SEG(2)} ${SEG(3)} ${SEG(5)}` };
    expect(run(['base', dir], env).code).toBe(0);
    const latest = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: key });
    expect(latest.code).toBe(1);
    expect(latest.out).toContain('missing from');
    expect(latest.calls).toEqual([]);
    // With a target the gap may lie after it: recover, with a warning.
    const to = run(['drill', dir, '--to', '2099-01-01 00:00:00+00'], {
      RELAY_BACKUP_KEY_FILE: key,
    });
    expect(to.code, to.out).toBe(0);
    expect(to.out).toContain('warning: a WAL segment after the base is missing');
  });

  it('REQ-272: --to picks the newest base taken before the target, a renamed base is refused, and a drill never touches the live stack', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' };
    expect(run(['base', dir], env).code).toBe(0);
    const first = files(dir).find((f) => f.endsWith('.tar.enc')) ?? '';
    spawnSync('sleep', ['1.1']);
    expect(run(['base', dir], env).code).toBe(0);
    // One second after the first base started: the second started at least that late.
    const s = first.slice(5, 21);
    const at = new Date(
      `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`,
    );
    const target = `${new Date(at.getTime() + 1000).toISOString().slice(0, 19).replace('T', ' ')}+00`;
    const drill = run(['drill', dir, '--to', target], { RELAY_BACKUP_KEY_FILE: key });
    expect(drill.code, drill.out).toBe(0);
    expect(drill.out).toContain(`using ${first.replace('.tar.enc', '')}`);
    expect(drill.calls.some((c) => /^docker compose (stop|down|run|up)/.test(c))).toBe(false);
    expect(drill.calls.some((c) => c.startsWith(`docker run --rm -i -e TO=${target}`))).toBe(true);
    const before = run(['drill', dir, '--to', '2000-01-01 00:00:00+00'], {
      RELAY_BACKUP_KEY_FILE: key,
    });
    expect(before.code).toBe(1);
    expect(before.out).toContain('no base backup');
    // A base copied under a newer name, with its checksum file, is refused: the name is checked.
    const renamed = join(dir, 'base-20991231T000000Z');
    writeFileSync(`${renamed}.tar.enc`, readFileSync(join(dir, first)));
    writeFileSync(
      `${renamed}.sha256.enc`,
      readFileSync(join(dir, first.replace('.tar.enc', '.sha256.enc'))),
    );
    const swapped = run(['drill', dir], { RELAY_BACKUP_KEY_FILE: key });
    expect(swapped.code).toBe(1);
    expect(swapped.out).toContain("doesn't match its checksum");
  });

  it('REQ-272: one run at a time per backup directory', () => {
    const dir = join(temp('relay-pitr-set-'), 'set');
    mkdirSync(dir, { recursive: true });
    // Another process holds the lock for two seconds; the stub docker keeps this off any stack.
    const holder = spawn('flock', [join(dir, '.lock'), 'sleep', '2'], { stdio: 'ignore' });
    spawnSync('sleep', ['0.3']);
    const r = run(['wal', dir], { RELAY_BACKUP_KEY_FILE: keyFile() });
    holder.kill();
    expect(r.code).toBe(1);
    expect(r.out).toContain('another db:pitr run is using');
    expect(r.calls).toEqual([]);
  });
  it('REQ-272: a restore stops the writers, closes the segment and waits for the archiver before shipping', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key }).code).toBe(0);
    const ok = run(['restore', dir, '--yes'], {
      RELAY_BACKUP_KEY_FILE: key,
      LIVE: '1',
      WAL_NAMES: `${SEG(2)} ${SEG(3)} ${SEG(4)}`,
    });
    expect(ok.code, ok.out).toBe(0);
    const stop = ok.calls.indexOf('docker compose stop api worker');
    const sw = ok.calls.findIndex((c) => c.includes('pg_switch_wal'));
    const waited = ok.calls.indexOf(`docker compose exec -T postgres test -f /wal/${SEG(4)}`);
    const shipped = ok.calls.indexOf(`docker compose exec -T postgres cat /wal/${SEG(4)}`);
    expect(stop).toBeGreaterThan(-1);
    expect(stop < sw && sw < waited && waited < shipped).toBe(true);
    expect(readdirSync(join(dir, 'wal'))).toContain(`${SEG(4)}.enc`);
  });

  it('REQ-272: an archiver that never copies the closed segment stops a restore to the latest point and restarts the writers; with --to it warns', () => {
    const key = keyFile();
    const fresh = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', fresh], { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' }).code).toBe(0);
    const stuck = { RELAY_BACKUP_KEY_FILE: key, LIVE: '1', ARCHIVER_STUCK: '1' };
    const latest = run(['restore', fresh, '--yes'], { ...stuck, RELAY_PITR_ARCHIVE_WAIT: '1' });
    expect(latest.code).toBe(1);
    expect(latest.out).toContain("hasn't copied");
    // It looked, waited a second and looked again before giving up.
    const looked = latest.calls.filter((c) => c.includes(`test -f /wal/${SEG(4)}`));
    expect(looked).toHaveLength(2);
    expect(latest.calls).toContain('docker compose start api worker');
    expect(latest.calls.some((c) => c.startsWith('docker run'))).toBe(false);
    const to = run(['restore', fresh, '--to', '2099-01-01 00:00:00+00', '--yes'], {
      ...stuck,
      // The wait loop is covered above; here only the outcome of giving up matters.
      RELAY_PITR_ARCHIVE_WAIT: '0',
    });
    expect(to.code, to.out).toBe(0);
    expect(to.out).toContain("warning: the archiver hasn't copied");
  });

  it('REQ-272: with Postgres down, a restore still ships what it had archived', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' }).code).toBe(0);
    const r = run(['restore', dir, '--yes'], {
      RELAY_BACKUP_KEY_FILE: key,
      PG_DOWN: '1',
      WAL_NAMES: `${SEG(2)} ${SEG(3)}`,
    });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("isn't answering");
    expect(r.calls).toContain(
      `docker compose run --rm --no-deps -T --entrypoint env postgres cat /wal/${SEG(3)}`,
    );
    expect(readdirSync(join(dir, 'wal')).sort()).toEqual([`${SEG(2)}.enc`, `${SEG(3)}.enc`]);
  });

  it('REQ-272: a failed swap names where the data is and keeps the recovered volume', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    expect(run(['base', dir], { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' }).code).toBe(0);
    const env = { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' };
    const aside = run(['restore', dir, '--yes'], { ...env, SWAP_FAILS: '1' });
    expect(aside.code).toBe(1);
    expect(aside.out).toMatch(/Nothing live was changed and the stack was started again/);
    expect(aside.out).toMatch(/recovered data is in volume relay-pitr-new-/);
    expect(aside.calls).toContain('docker compose up -d');
    const into = run(['restore', dir, '--yes'], { ...env, SWAP_FAILS: '2' });
    expect(into.code).toBe(1);
    expect(into.out).toMatch(/previous data is whole in volume relay-pitr-old-/);
    expect(into.calls.some((c) => c.startsWith('docker compose up'))).toBe(false);
    for (const r of [aside, into]) {
      expect(r.calls.some((c) => c.startsWith('docker volume rm -f relay-pitr-new-'))).toBe(false);
      expect(r.calls.some((c) => c.startsWith('docker volume rm relay-pitr-new-'))).toBe(false);
    }
    const up = run(['restore', dir, '--yes'], { ...env, UP_FAILS: '1' });
    expect(up.code).toBe(1);
    expect(up.out).toContain('the restore itself succeeded');
    expect(up.out).toContain("Don't run restore again");
  });

  it('REQ-272: a --to before a later restore asks which timeline to follow', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = { RELAY_BACKUP_KEY_FILE: key, WAL_NAMES: `${SEG(2)} 00000002.history` };
    expect(run(['base', dir], env).code).toBe(0);
    // The history file was shipped after the target: a restore happened after it.
    const later = new Date('2099-06-01T00:00:00Z');
    utimesSync(join(dir, 'wal', '00000002.history.enc'), later, later);
    const to = ['--to', '2099-01-01 00:00:00+00'];
    const key1 = { RELAY_BACKUP_KEY_FILE: key, NO_WAL: '1' };
    const refused = run(['restore', dir, ...to, '--yes'], key1);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('--timeline current');
    expect(refused.calls.some((c) => c.startsWith('docker run'))).toBe(false);
    const drill = run(['drill', dir, ...to], key1);
    expect(drill.code, drill.out).toBe(0);
    expect(drill.out).toContain('following latest');
    const chosen = run(['drill', dir, ...to, '--timeline', 'current'], key1);
    expect(chosen.code, chosen.out).toBe(0);
    expect(chosen.calls.some((c) => c.includes('-e TL=current'))).toBe(true);
    const bad = run(['drill', dir, '--timeline', "1'; x"], key1);
    expect(bad.code).toBe(2);
  });

  it('REQ-272: a file already shipped is pruned only if it matches, and a partial segment is dropped', () => {
    const key = keyFile();
    const dir = join(temp('relay-pitr-set-'), 'set');
    const env = { RELAY_BACKUP_KEY_FILE: key, WAL_NAMES: SEG(2) };
    expect(run(['wal', dir], env).code).toBe(0);
    const differs = run(['wal', dir], { ...env, WAL_NAMES: SEG(2), WAL_SALT: 'x' });
    expect(differs.code, differs.out).toBe(0);
    // Same name and sum in the archive, so it is pruned without a second copy.
    expect(differs.calls.filter((c) => c.includes('cat /wal/'))).toEqual([]);
    const partial = run(['wal', dir], { ...env, WAL_NAMES: `${SEG(5)}.partial` });
    expect(partial.code).toBe(0);
    expect(partial.calls).toContain(`docker compose exec -T postgres rm -f /wal/${SEG(5)}.partial`);
    expect(readdirSync(join(dir, 'wal'))).toEqual([`${SEG(2)}.enc`]);
  });
});

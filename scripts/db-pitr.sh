#!/usr/bin/env bash
# Point-in-time recovery for the compose database (REQ-272, D-405, RUNBOOK "Point-in-time
# recovery"). Physical base backups and archived WAL, each compressed and encrypted on the host
# (openssl AES-256-CBC, PBKDF2-SHA256) under RELAY_BACKUP_KEY_FILE before it is written to the
# backup directory, which should be off-host storage (a mounted bucket or share). WAL archiving
# needs the compose.pitr.yaml overlay; the graded compose file is unchanged. Linux hosts (GNU date).
#
#   bash scripts/db-pitr.sh base <dir>                          base backup, then ship new WAL
#   bash scripts/db-pitr.sh wal <dir>                           ship WAL archived since last time
#   bash scripts/db-pitr.sh restore <dir> [--to <time>] [--timeline <tl>] --yes
#                                                               replace the compose database
#   bash scripts/db-pitr.sh drill <dir> [--to <time>] [--timeline <tl>]
#                                                               recover into a throwaway volume
#
# <time> is a timestamp with its zone, e.g. '2026-12-01 09:30:00+00'. Without --to, recovery
# replays every shipped WAL segment. <tl> is latest (Postgres's default), current (the base's own
# timeline) or a timeline number; it matters only after an earlier restore (RUNBOOK). A restore recovers into a new volume first and swaps it in
# only once Postgres has promoted there; the old data is kept in a volume it names.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/db-role-defaults.sh
source "$script_dir/db-role-defaults.sh"

PROG=db:pitr
die() {
  echo "$PROG: $*" >&2
  exit "${2:-1}"
}
usage() {
  die "usage: db-pitr.sh base|wal <dir> | restore <dir> [--to <time>] [--timeline <tl>] --yes | drill <dir> [--to <time>] [--timeline <tl>]" 2
}

cmd=${1:-}
dir=${2:-}
[[ -n "$cmd" && -n "$dir" ]] || usage
shift 2
to=""
timeline=""
yes=0
while (($#)); do
  case "$1" in
    --to)
      [[ $# -ge 2 && -n "$2" ]] || usage
      to=$2
      shift 2
      ;;
    --timeline)
      [[ $# -ge 2 && "$2" =~ ^(latest|current|[0-9]{1,8})$ ]] ||
        die "--timeline must be latest, current or a timeline number" 2
      timeline=$2
      shift 2
      ;;
    --yes)
      yes=1
      shift
      ;;
    *) die "unknown option $1" 2 ;;
  esac
done
# The target reaches a postgres setting: only a timestamp with an explicit zone, so the host and
# the server read the same instant whatever their TimeZone.
if [[ -n "$to" && ! "$to" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[T\ ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([+-][0-9]{2}(:?[0-9]{2})?|Z)$ ]]; then
  die "--to must be a timestamp with a zone, like '2026-12-01 09:30:00+00'" 2
fi

key=${RELAY_BACKUP_KEY_FILE:-}
[[ -n "$key" ]] || die "set RELAY_BACKUP_KEY_FILE to a file holding the backup passphrase"
[[ -s "$key" ]] || die "RELAY_BACKUP_KEY_FILE is missing or empty"
# Anyone who can read the passphrase can read every backup.
mode=$(stat -L -c %a "$key" 2> /dev/null || stat -L -f %Lp "$key")
[[ $((8#$mode & 8#077)) -eq 0 ]] ||
  die "RELAY_BACKUP_KEY_FILE must not be readable by group or others (chmod 600)"
# The low PBKDF2 count below is safe only for a random passphrase (REQ-276, ASVS 11.4.4): refuse
# anything shorter than `openssl rand -base64 32` would give, which rules out most typed phrases.
# Restore and drill only warn, so a set written with an older, shorter passphrase still reads.
if (($(head -n 1 "$key" | tr -d '\r\n' | wc -c) < 32)); then
  msg="RELAY_BACKUP_KEY_FILE must hold a random passphrase of at least 32 characters (openssl rand -base64 32)"
  case "$cmd" in
    base | wal) die "$msg" ;;
    *) echo "$PROG: warning: $msg" >&2 ;;
  esac
fi
command -v openssl > /dev/null || die "openssl is required on this host"

# Compressed first (a forced WAL switch leaves most of a 16 MB segment empty), then encrypted. The
# passphrase is random (RUNBOOK), so a modest PBKDF2 count keeps a restore of thousands of WAL
# files quick without weakening it; the digest is pinned so OpenSSL and LibreSSL agree.
CIPHER=(-aes-256-cbc -pbkdf2 -iter 10000 -md sha256)
enc() { gzip -1 | openssl enc "${CIPHER[@]}" -salt -pass "file:$key"; }
dec() { openssl enc -d "${CIPHER[@]}" -pass "file:$key" | gunzip; }
sha() { (sha256sum 2> /dev/null || shasum -a 256) | cut -d' ' -f1; }

umask 077
stamp() { date -u +%Y%m%dT%H%M%SZ; }

# Everything plaintext lives in one private directory that every exit path removes, including
# Ctrl-C and a timer's SIGTERM (an EXIT trap alone doesn't run for those).
work=""
pending=""
vols=()
stopped=""
cleanup() {
  [[ -z "$work" ]] || rm -rf "$work"
  [[ -z "$pending" ]] || rm -f "$pending"
  local v
  for v in "${vols[@]+"${vols[@]}"}"; do docker volume rm -f "$v" > /dev/null 2>&1 || true; done
  # A restore that stopped the app and worker, then failed before the swap, starts them again.
  # shellcheck disable=SC2086
  [[ -z "$stopped" ]] || docker compose start $stopped > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP
private_dir() { work=$(mktemp -d "${TMPDIR:-/tmp}/relay-pitr.XXXXXX"); }

# One run at a time per backup directory: a minute's `wal` overlapping a slow one, or the nightly
# base, would otherwise write the same file twice.
lock() {
  mkdir -p "$dir"
  chmod 700 "$dir"
  if command -v flock > /dev/null; then
    exec 9> "$dir/.lock"
    flock -w "${1:-0}" 9 || die "another db:pitr run is using $dir"
  fi
}

# Runs a command in the postgres service: in the running container, or, when Postgres is down,
# in a one-off container on the same volumes, so a restore after a crash still ships what the
# archiver had already copied to /wal.
pg_up=""
pg() {
  if [[ -z "$pg_up" ]]; then
    pg_up=0
    if docker compose exec -T postgres true > /dev/null 2>&1; then pg_up=1; fi
  fi
  if [[ $pg_up == 1 ]]; then
    docker compose exec -T postgres "$@"
  else
    docker compose run --rm --no-deps -T --entrypoint env postgres "$@"
  fi
}

apply_role_defaults() {
  docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q <<SQL
$(relay_db_role_defaults_sql)
$(relay_db_role_defaults_check_sql)
SQL
}

# A segment name's position (log and segment), the same on every timeline.
pos() { echo $((16#${1:8:8} * 256 + 16#${1:16:8})); }

# Ships archived WAL not yet in <dir>/wal, oldest first, then removes it from the archive volume.
# Each file is checked against the archive's own checksum of it, by decrypting it again, and is
# flushed to disk before the archive's copy goes.
sync_wal() {
  mkdir -p "$dir/wal"
  chmod 700 "$dir/wal"
  # A stack without compose.pitr.yaml has no archive: a base still restores to its own end
  # (a rollback point before an upgrade), but there is nothing to replay past it.
  if ! pg test -d /wal 2> /dev/null; then
    [[ "$cmd" != wal ]] || die "no /wal in the postgres container; is compose.pitr.yaml in use?"
    echo "$PROG: no WAL archive (compose.pitr.yaml not in use): nothing to ship"
    return 0
  fi
  [[ -n "$work" ]] || private_dir
  local names n=0 seg want got
  names=$(pg sh -c 'ls /wal' | tr -d '\r')
  for seg in $names; do
    # A segment Postgres renamed when a restore promoted mid-segment: never needed again.
    if [[ "$seg" =~ ^[0-9A-F]{24}\.partial$ ]]; then
      pg rm -f "/wal/$seg"
      continue
    fi
    # A segment, a backup label, or a timeline history file (needed to follow a restore's new
    # timeline: without it, recovery replays the old one past the branch). Nothing else.
    [[ "$seg" =~ ^([0-9A-F]{24}(\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ ]] || continue
    want=$(pg sha256sum "/wal/$seg" | cut -d' ' -f1)
    [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "can't read /wal/$seg; left in the archive"
    if [[ -e "$dir/wal/$seg.enc" ]]; then
      # Shipped before, but still here (a run stopped before pruning): prune only the same bytes.
      got=$(dec < "$dir/wal/$seg.enc" | sha)
      [[ "$want" == "$got" ]] || die "$seg differs from its shipped copy; left in the archive"
    else
      pending=$(mktemp "$dir/wal/.$seg.XXXXXX")
      pg cat "/wal/$seg" | enc > "$pending"
      got=$(dec < "$pending" | sha)
      [[ "$want" == "$got" ]] || die "shipping $seg didn't round-trip; left in the archive"
      mv "$pending" "$dir/wal/$seg.enc"
      pending=""
      sync "$dir/wal/$seg.enc" "$dir/wal" 2> /dev/null || sync
      n=$((n + 1))
    fi
    # Shipped and checked: the archive volume would otherwise grow by a segment a minute.
    pg rm -f "/wal/$seg"
  done
  echo "$PROG: $n new WAL file(s) in $dir/wal"
}

base_backup() {
  local name file tmp
  name="base-$(stamp)"
  # Names are to the second: one taken in the same second as the last waits for the next.
  if [[ -e "$dir/$name.tar.enc" ]]; then
    sleep 1
    name="base-$(stamp)"
  fi
  file="$dir/$name.tar.enc"
  [[ ! -e "$file" ]] || die "$file already exists; wait a second and run again"
  tmp=$(mktemp "$dir/.$name.XXXXXX")
  # -X fetch puts the WAL the backup needs inside the tar, so a base alone restores to its end.
  if ! docker compose exec -T postgres pg_basebackup -U relay -D - -Ft -X fetch -c fast |
    enc > "$tmp"; then
    rm -f "$tmp"
    die "pg_basebackup failed"
  fi
  # An empty tar encrypts to a block or two: a real base is megabytes.
  if (($(wc -c < "$tmp") <= 65536)); then
    rm -f "$tmp"
    die "pg_basebackup wrote nothing usable"
  fi
  # The ciphertext's sum and the base's name, kept encrypted beside it: a restore refuses a
  # damaged file, or one renamed to look newer, before decrypting it.
  printf '%s %s\n' "$(sha < "$tmp")" "$name" | enc > "$dir/$name.sha256.enc"
  mv "$tmp" "$file"
  local bytes
  bytes=$(wc -c < "$file" | tr -d ' ')
  echo "$PROG: wrote $file ($bytes bytes)"
  # System health shows the newest recorded backup (REQ-433); the base is good either way.
  if ! docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -qc \
    "INSERT INTO backup_records (kind, bytes) VALUES ('pitr_base', $bytes)" > /dev/null; then
    echo "$PROG: warning: couldn't record the base for System health" >&2
  fi
}

# Decrypts the newest base taken before --to, every timeline history file, and the WAL from that
# base's first segment on, into the private directory, and checks the segments run unbroken.
prepare() {
  local base="" name f s want got start first last p q bt tt="" later=""
  [[ -n "$work" ]] || private_dir
  [[ -z "$to" ]] || tt=$(date -u -d "$to" +%s) || die "can't read --to $to"
  for f in "$dir"/base-*.tar.enc; do
    [[ -e "$f" ]] || continue
    name=$(basename "$f" .tar.enc)
    [[ "$name" =~ ^base-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z$ ]] || continue
    if [[ -n "$to" ]]; then
      bt=$(date -u -d "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} ${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]} UTC" +%s)
      ((bt < tt)) || continue
    fi
    base=$f
  done
  [[ -n "$base" ]] || die "no base backup in $dir${to:+ taken before $to}"
  name=$(basename "$base" .tar.enc)
  [[ -e "$dir/$name.sha256.enc" ]] || die "$name has no checksum file; not using it"
  want=$(dec < "$dir/$name.sha256.enc" 2> /dev/null) ||
    die "can't decrypt $dir/$name.sha256.enc (wrong RELAY_BACKUP_KEY_FILE?)"
  got="$(sha < "$base") $name"
  [[ "$want" == "$got" ]] || die "$base doesn't match its checksum; not restoring it"
  dec < "$base" > "$work/base.tar" || die "can't decrypt $base"
  start=$(tar xOf "$work/base.tar" backup_label 2> /dev/null |
    sed -nE 's/^START WAL LOCATION: .*\(file ([0-9A-F]{24})\)$/\1/p')
  [[ -n "$start" ]] || die "$base has no backup_label"
  mkdir "$work/wal"
  first=$(pos "$start")
  last=$first
  local -A have=()
  for f in "$dir"/wal/*.enc; do
    [[ -e "$f" ]] || continue
    s=$(basename "$f" .enc)
    if [[ "$s" =~ ^[0-9A-F]{24}$ ]]; then
      p=$(pos "$s")
      ((p >= first)) || continue
      have[$p]=1
      ((p <= last)) || last=$p
    elif [[ "$s" =~ ^[0-9A-F]{8}\.history$ ]]; then
      # A history file is shipped after the restore that made it. One shipped after the target
      # means a restore happened later than --to, and "latest" would follow that restore's
      # timeline: the target would land on its branch point, not on what the target names.
      [[ -z "$to" ]] || (($(stat -c %Y "$f") <= tt)) || later+=" $s"
    else
      continue
    fi
    dec < "$f" > "$work/wal/$s" || die "can't decrypt $f"
  done
  # A missing segment would end recovery early and still promote: everything after it lost.
  for ((q = first + 1; q <= last; q++)); do
    [[ -z "${have[$q]+x}" ]] || continue
    [[ -n "$to" ]] || die "a WAL segment after the base is missing from $dir/wal; recovery would stop there"
    echo "$PROG: warning: a WAL segment after the base is missing; recovery fails if $to is past it" >&2
    break
  done
  if [[ -n "$later" && -z "$timeline" ]]; then
    local msg="a restore after $to made${later}; say which line to follow: --timeline latest (through that restore) or --timeline current (the base's own, as it was before it)"
    [[ "$cmd" == drill ]] || die "$msg"
    echo "$PROG: warning: $msg; following latest" >&2
  fi
  echo "$PROG: using $name and $(find "$work/wal" -type f | wc -l | tr -d ' ') WAL file(s)" >&2
}

# The shell a recovery container runs on an empty volume: lay the base down, replay WAL to the
# target, wait for the promotion, then stop cleanly with the recovery settings removed, so the
# next start is an ordinary one.
read -r -d '' RECOVER << 'SH' || true
set -eu
D=/var/lib/postgresql/data
# gosu on the Debian images (the stack's pgvector one), su-exec on Alpine.
if command -v gosu > /dev/null; then asp() { gosu postgres "$@"; }; else asp() { su-exec postgres "$@"; }; fi
mkdir -p /r && tar xf - -C /r
tar xf /r/base.tar -C "$D"
touch "$D/recovery.signal"
cp "$D/postgresql.auto.conf" /r/auto.conf
{
  echo "restore_command = 'cp /r/wal/%f %p'"
  # On, with no command: the new timeline's history file and segments wait as .ready, and the
  # stack's archive_command ships them on its first start.
  echo "archive_mode = on"
  echo "archive_command = ''"
  echo "listen_addresses = ''"
  if [ -n "$TO" ]; then
    echo "recovery_target_time = '$TO'"
    echo "recovery_target_action = promote"
  fi
  [ -z "$TL" ] || echo "recovery_target_timeline = '$TL'"
} >> "$D/postgresql.auto.conf"
chown -R postgres:postgres "$D" /r && chmod 700 "$D"
asp pg_ctl -D "$D" -w -t 3600 -l /r/recovery.log start > /dev/null || {
  grep -E 'FATAL|PANIC' /r/recovery.log | tail -3 >&2
  exit 1
}
i=0
until [ "$(asp psql -U relay -d relay -Atc 'SELECT pg_is_in_recovery()')" = f ]; do
  i=$((i + 1))
  # A target past the last WAL, or a broken segment, stops the server: say why, don't wait.
  if ! asp pg_ctl -D "$D" status > /dev/null || [ "$i" -ge 3600 ]; then
    grep -E 'FATAL|PANIC' /r/recovery.log | tail -3 >&2
    exit 1
  fi
  sleep 1
done
asp psql -U relay -d relay -Atc "SELECT 'recovered to ' || coalesce(pg_last_xact_replay_timestamp()::text, 'the end of the base backup') || CASE WHEN to_regclass('runs') IS NULL THEN '' ELSE ', runs: ' || (SELECT count(*) FROM runs) END || CASE WHEN to_regclass('pgmigrations') IS NULL THEN '' ELSE ', migrations: ' || (SELECT count(*) FROM pgmigrations) END" >&2
asp pg_ctl -D "$D" -w -m fast stop > /dev/null
cp /r/auto.conf "$D/postgresql.auto.conf" && chown postgres:postgres "$D/postgresql.auto.conf"
SH

# Recovers into a new volume with the stack's Postgres image and prints its name. Nothing live
# is touched; a failure leaves only the throwaway volume, which cleanup removes.
recover_into_new_volume() {
  local image vol
  image=$(docker compose config --images postgres | head -n1) || die "no postgres image in compose"
  [[ -n "$image" ]] || die "no postgres image in compose"
  vol="relay-pitr-$1-$(stamp | tr 'A-Z' 'a-z')-$$"
  vols+=("$vol")
  tar cf - -C "$work" base.tar wal |
    docker run --rm -i -e "TO=$to" -e "TL=$timeline" -v "$vol:/var/lib/postgresql/data" --entrypoint sh "$image" -c "$RECOVER" ||
    die "recovery failed; nothing live was changed"
  newvol=$vol
}

# Before a restore, stop everything that writes, close the current WAL segment, wait until the
# archiver has it, and ship the archive, so "the latest point" is the last commit. If Postgres is
# down, ship what it had already archived.
ship_latest() {
  local seg i wait=${RELAY_PITR_ARCHIVE_WAIT:-60}
  if [[ "$(docker compose exec -T postgres psql -U relay -d relay -Atc 'SELECT 1' 2> /dev/null | tr -d '\r')" != 1 ]]; then
    echo "$PROG: the live database isn't answering; restoring from what it had archived" >&2
    sync_wal
    return 0
  fi
  stopped=$(docker compose ps --services --status running | grep -vx postgres | tr '\n' ' ' || true)
  # shellcheck disable=SC2086
  [[ -z "${stopped// /}" ]] || docker compose stop $stopped
  [[ -n "${stopped// /}" ]] || stopped=""
  seg=$(docker compose exec -T postgres psql -U relay -d relay -Atc \
    'SELECT pg_walfile_name(pg_switch_wal())' | tr -d '\r')
  [[ "$seg" =~ ^[0-9A-F]{24}$ ]] || die "couldn't switch WAL segments"
  if pg test -d /wal 2> /dev/null; then
    for ((i = 0; ; i++)); do
      pg test -f "/wal/$seg" 2> /dev/null && break
      [[ ! -e "$dir/wal/$seg.enc" ]] || break
      if ((i >= wait)); then
        local msg="the archiver hasn't copied $seg after $wait s (see pg_stat_archiver)"
        [[ -n "$to" ]] || die "$msg; restoring to the latest point would miss commits. Fix the archiver, or pass --to"
        echo "$PROG: warning: $msg; commits after the last shipped segment can't be reached" >&2
        break
      fi
      sleep 1
    done
  fi
  sync_wal
}

newvol=""
restore() {
  [[ $yes -eq 1 ]] || die "this replaces the current database; rerun with --yes"
  lock 300
  ship_latest
  prepare
  recover_into_new_volume new
  # Promoted: from here the recovered volume is kept whatever fails, and named in every message.
  vols=()
  local old D=/var/lib/postgresql/data
  old="relay-pitr-old-$(stamp | tr 'A-Z' 'a-z')"
  # Only now stop the stack and swap. The old data is copied aside, never dropped, and the WAL
  # archive volume is left alone. This needs room for the recovered data, a copy of the live
  # data and the live data itself (RUNBOOK).
  docker compose stop
  docker volume create "$old" > /dev/null
  if ! docker compose run --rm --no-deps -T -v "$old:/old" --entrypoint sh postgres -c \
    "set -e; cp -a $D/. /old/"; then
    docker compose up -d > /dev/null 2>&1 || true
    die "copying the live data aside failed (out of disk space?). Nothing live was changed and the stack was started again; the recovered data is in volume $newvol, and $old holds a partial copy to remove"
  fi
  stopped=""
  docker compose run --rm --no-deps -T -v "$newvol:/new" --entrypoint sh postgres -c \
    "set -e; find $D -mindepth 1 -delete; cp -a /new/. $D/" ||
    die "putting the recovered data in place failed: the live data volume is incomplete and the stack is stopped. The previous data is whole in volume $old and the recovered data in $newvol; see RUNBOOK \"If a restore fails during the swap\""
  docker volume rm "$newvol" > /dev/null || true
  local ok_msg="the restore itself succeeded (previous data kept in volume $old), but"
  docker compose up -d --wait postgres ||
    die "$ok_msg Postgres didn't become healthy: check docker compose ps and logs. Don't run restore again"
  apply_role_defaults
  pg_up=""
  docker compose up -d --wait ||
    die "$ok_msg the stack didn't become healthy: check docker compose ps and logs. Don't run restore again"
  echo "$PROG: restored from $dir; previous data kept in volume $old (docker volume rm $old when sure)"
  # The restored database is on a new timeline: later restores need a base taken on it.
  (base_backup) || die "$ok_msg the new base backup failed: run pnpm db:pitr base $dir once it is fixed"
  (sync_wal) || die "$ok_msg shipping its WAL failed: run pnpm db:pitr wal $dir once it is fixed"
  echo "$PROG: next: pnpm verify:smoke"
}

drill() {
  local start=$SECONDS
  lock 300
  prepare
  recover_into_new_volume drill
  echo "$PROG: drill passed in $((SECONDS - start)) s; the live database was not touched"
}

case "$cmd" in
  base)
    lock 300
    base_backup
    sync_wal
    ;;
  wal)
    lock 0
    sync_wal
    ;;
  restore) restore ;;
  drill) drill ;;
  *) usage ;;
esac

#!/usr/bin/env bash
# Point-in-time recovery for the compose database (REQ-272, D-405, RUNBOOK "Point-in-time
# recovery"). Physical base backups and archived WAL, each compressed and encrypted on the host
# (openssl AES-256-CBC, PBKDF2-SHA256) under RELAY_BACKUP_KEY_FILE before it is written to the
# backup directory, which should be off-host storage (a mounted bucket or share). WAL archiving
# needs the compose.pitr.yaml overlay; the graded compose file is unchanged. Linux hosts (GNU date).
#
#   bash scripts/db-pitr.sh base <dir>                          base backup, then ship new WAL
#   bash scripts/db-pitr.sh wal <dir>                           ship WAL archived since last time
#   bash scripts/db-pitr.sh restore <dir> [--to <time>] --yes   replace the compose database
#   bash scripts/db-pitr.sh drill <dir> [--to <time>]           recover into a throwaway volume
#
# <time> is a timestamp with its zone, e.g. '2026-12-01 09:30:00+00'. Without --to, recovery
# replays every shipped WAL segment. A restore recovers into a new volume first and swaps it in
# only once Postgres has promoted there; the old data is kept in a volume it names.
set -euo pipefail

PROG=db:pitr
die() {
  echo "$PROG: $*" >&2
  exit "${2:-1}"
}
usage() {
  die "usage: db-pitr.sh base|wal <dir> | restore <dir> [--to <time>] --yes | drill <dir> [--to <time>]" 2
}

cmd=${1:-}
dir=${2:-}
[[ -n "$cmd" && -n "$dir" ]] || usage
shift 2
to=""
yes=0
while (($#)); do
  case "$1" in
    --to)
      [[ $# -ge 2 && -n "$2" ]] || usage
      to=$2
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
vols=()
cleanup() {
  [[ -z "$work" ]] || rm -rf "$work"
  local v
  for v in "${vols[@]+"${vols[@]}"}"; do docker volume rm -f "$v" > /dev/null 2>&1 || true; done
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP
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

# A segment name's position (log and segment), the same on every timeline.
pos() { echo $((16#${1:8:8} * 256 + 16#${1:16:8})); }

# Ships archived WAL not yet in <dir>/wal, oldest first, then removes it from the archive volume.
# Each file is checked by decrypting it again before it is published under its final name.
sync_wal() {
  mkdir -p "$dir/wal"
  chmod 700 "$dir/wal"
  # A stack without compose.pitr.yaml has no archive: a base still restores to its own end
  # (a rollback point before an upgrade), but there is nothing to replay past it.
  if ! docker compose exec -T postgres test -d /wal 2> /dev/null; then
    [[ "$cmd" != wal ]] || die "no /wal in the postgres container; is compose.pitr.yaml in use?"
    echo "$PROG: no WAL archive (compose.pitr.yaml not in use): nothing to ship"
    return 0
  fi
  [[ -n "$work" ]] || private_dir
  local names n=0 seg want got tmp
  names=$(docker compose exec -T postgres sh -c 'ls /wal' | tr -d '\r')
  for seg in $names; do
    # A segment, a backup label, or a timeline history file (needed to follow a restore's new
    # timeline: without it, recovery replays the old one past the branch). Nothing else.
    [[ "$seg" =~ ^([0-9A-F]{24}(\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ ]] || continue
    if [[ ! -e "$dir/wal/$seg.enc" ]]; then
      docker compose exec -T postgres cat "/wal/$seg" > "$work/seg"
      want=$(sha < "$work/seg")
      tmp=$(mktemp "$dir/wal/.$seg.XXXXXX")
      enc < "$work/seg" > "$tmp"
      got=$(dec < "$tmp" | sha)
      [[ "$want" == "$got" ]] || die "shipping $seg didn't round-trip; left in the archive"
      mv "$tmp" "$dir/wal/$seg.enc"
      n=$((n + 1))
    fi
    # Shipped and checked: the archive volume would otherwise grow by a segment a minute.
    docker compose exec -T postgres rm -f "/wal/$seg"
  done
  rm -f "$work/seg"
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
  echo "$PROG: wrote $file ($(wc -c < "$file" | tr -d ' ') bytes)"
}

# Decrypts the newest base taken before --to, every timeline history file, and the WAL from that
# base's first segment on, into the private directory, and checks the segments run unbroken.
prepare() {
  local base="" name f s want got start first last p q bt tt=""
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
    elif [[ ! "$s" =~ ^[0-9A-F]{8}\.history$ ]]; then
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
  echo "$PROG: using $name and $(find "$work/wal" -type f | wc -l | tr -d ' ') WAL file(s)" >&2
}

# The shell a recovery container runs on an empty volume: lay the base down, replay WAL to the
# target, wait for the promotion, then stop cleanly with the recovery settings removed, so the
# next start is an ordinary one.
read -r -d '' RECOVER << 'SH' || true
set -eu
D=/var/lib/postgresql/data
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
} >> "$D/postgresql.auto.conf"
chown -R postgres:postgres "$D" /r && chmod 700 "$D"
su-exec postgres pg_ctl -D "$D" -w -t 3600 -l /r/recovery.log start > /dev/null || {
  grep -E 'FATAL|PANIC' /r/recovery.log | tail -3 >&2
  exit 1
}
i=0
until [ "$(su-exec postgres psql -U relay -d relay -Atc 'SELECT pg_is_in_recovery()')" = f ]; do
  i=$((i + 1))
  # A target past the last WAL, or a broken segment, stops the server: say why, don't wait.
  if ! su-exec postgres pg_ctl -D "$D" status > /dev/null || [ "$i" -ge 3600 ]; then
    grep -E 'FATAL|PANIC' /r/recovery.log | tail -3 >&2
    exit 1
  fi
  sleep 1
done
su-exec postgres psql -U relay -d relay -Atc "SELECT 'recovered to ' || coalesce(pg_last_xact_replay_timestamp()::text, 'the end of the base backup') || CASE WHEN to_regclass('runs') IS NULL THEN '' ELSE ', runs: ' || (SELECT count(*) FROM runs) END || CASE WHEN to_regclass('pgmigrations') IS NULL THEN '' ELSE ', migrations: ' || (SELECT count(*) FROM pgmigrations) END" >&2
su-exec postgres pg_ctl -D "$D" -w -m fast stop > /dev/null
cp /r/auto.conf "$D/postgresql.auto.conf" && chown postgres:postgres "$D/postgresql.auto.conf"
SH

# Recovers into a new volume with the stack's Postgres image and prints its name. Nothing live
# is touched; a failure leaves only the throwaway volume, which cleanup removes.
recover_into_new_volume() {
  local image vol
  image=$(docker compose config --images | grep -m1 '^postgres') || die "no postgres image in compose"
  vol="relay-pitr-$1-$(stamp | tr 'A-Z' 'a-z')-$$"
  vols+=("$vol")
  tar cf - -C "$work" base.tar wal |
    docker run --rm -i -e "TO=$to" -v "$vol:/var/lib/postgresql/data" --entrypoint sh "$image" -c "$RECOVER" ||
    die "recovery failed; nothing live was changed"
  newvol=$vol
}

# Before a restore, ship whatever the live archive holds, after closing the current segment, so
# "the latest point" is the latest commit, not the last minute's shipping.
ship_latest() {
  local seg i
  if ! seg=$(docker compose exec -T postgres psql -U relay -d relay -Atc \
    'SELECT pg_walfile_name(pg_switch_wal())' 2> /dev/null | tr -d '\r') || [[ -z "$seg" ]]; then
    echo "$PROG: the live database isn't running; restoring from what was already shipped" >&2
    return 0
  fi
  docker compose exec -T postgres test -d /wal 2> /dev/null || return 0
  for ((i = 0; i < 60; i++)); do
    docker compose exec -T postgres psql -U relay -d relay -Atc \
      "SELECT last_archived_wal >= '$seg' FROM pg_stat_archiver" 2> /dev/null | grep -q t && break
    sleep 1
  done
  sync_wal
}

newvol=""
restore() {
  [[ $yes -eq 1 ]] || die "this replaces the current database; rerun with --yes"
  lock 300
  ship_latest
  prepare
  recover_into_new_volume new
  local old
  old="relay-pitr-old-$(stamp | tr 'A-Z' 'a-z')"
  # Promoted: only now stop the stack and swap. The old data is kept, never dropped, and the WAL
  # archive volume is left alone.
  docker compose stop
  docker volume create "$old" > /dev/null
  docker compose run --rm --no-deps -T -v "$newvol:/new" -v "$old:/old" --entrypoint sh postgres -c \
    'set -e; D=/var/lib/postgresql/data; cp -a "$D"/. /old/; find "$D" -mindepth 1 -delete; cp -a /new/. "$D"/' ||
    die "swapping the data failed; the previous data is in volume $old"
  docker compose up -d --wait ||
    die "the stack didn't start on the restored data; the previous data is in volume $old"
  echo "$PROG: restored from $dir; previous data kept in volume $old (docker volume rm $old when sure)"
  # The restored database is on a new timeline: later restores need a base taken on it.
  base_backup
  sync_wal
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

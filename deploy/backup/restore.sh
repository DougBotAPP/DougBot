#!/bin/sh
# Restores one backup of deploy/backup/backup.sh (https://dougbot.app/docs/install-on-a-server#backups),
# with the app and the WhatsApp gateway stopped, from the same bucket settings (S3_*, S3_BACKUP_BUCKET):
#   restore.sh STAMP      the backup dougbot-STAMP (as `backup.sh list` shows, 20261020-030000)
#   restore.sh latest     the newest one
# Into the Postgres of DATABASE_URL: the app's database under its name there, each other database
# (evogo_*) under its own. A database that has tables is replaced only with RESTORE_REPLACE=yes, and
# nothing is changed until every part has come down, decrypted and been checked.
#   BACKUP_AGE_IDENTITY  the age private key's file, for a backup taken with BACKUP_AGE_RECIPIENT
#   RESTORE_FILES_DIR    where the files go (the files volume, mounted); without it they aren't restored
#   RESTORE_SECRET_FILE  where the master secret goes, for a backup that has it
set -eu

: "${S3_BACKUP_BUCKET:?set the bucket of the backups (S3_BACKUP_BUCKET)}"
: "${DATABASE_URL:?set DATABASE_URL, the database to restore into}"
export RCLONE_CONFIG=/dev/null
export RCLONE_S3_PROVIDER="${S3_PROVIDER:-Cloudflare}"
export RCLONE_S3_ENDPOINT="${S3_ENDPOINT:-}"
export RCLONE_S3_REGION="${S3_REGION:-auto}"
export RCLONE_S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-}"
export RCLONE_S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-}"
export RCLONE_S3_NO_CHECK_BUCKET=true
bucket=":s3:${S3_BACKUP_BUCKET}"
replace=${RESTORE_REPLACE:-no}

say() { echo "restore: $*" >&2; }
fail() {
  say "$*"
  exit 1
}

base=${DATABASE_URL%%\?*}
query=
case $DATABASE_URL in *\?*) query="?${DATABASE_URL#*\?}" ;; esac
main=${base##*/}
db_url() { printf '%s/%s%s' "${base%/*}" "$1" "$query"; }
admin=$(db_url postgres)

stamp=${1:?usage: restore.sh STAMP | latest}
prefix=dougbot
case $stamp in
  agentes-*) prefix=agentes; stamp=${stamp#agentes-} ;;
  dougbot-*) stamp=${stamp#dougbot-} ;;
esac
if [ "$stamp" = latest ] && [ "$prefix" = dougbot ]; then
  stamp=$(rclone lsf --max-depth 1 --files-only --include 'dougbot-*.dump' --include 'dougbot-*.dump.age' "$bucket" |
    sed -n 's/^dougbot-\([0-9]\{8\}-[0-9]\{6\}\)\.dump\(\.age\)\{0,1\}$/\1/p' | sort | tail -n 1)
  [ -n "$stamp" ] || fail "no backup in the bucket"
fi
case $stamp in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *) fail "expected a backup stamp such as 20261020-030000" ;;
esac
parts=$(rclone lsf --max-depth 1 --files-only --include "${prefix}-${stamp}.*" "$bucket")
case $parts in
  *"${prefix}-${stamp}.dump"*) ;;
  *) fail "${prefix}-${stamp} has no database dump in the bucket (backup.sh list shows them)" ;;
esac

work=$(mktemp -d)
stage=""
trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT
umask 077
say "bringing ${prefix}-${stamp} down: $(echo "$parts" | tr '\n' ' ')"
for part in $parts; do
  rclone copyto "${bucket}/${part}" "$work/$part"
  case $part in
    *.age)
      [ -n "${BACKUP_AGE_IDENTITY:-}" ] || fail "$part is encrypted: set BACKUP_AGE_IDENTITY to the age private key's file"
      age --decrypt --identity "$BACKUP_AGE_IDENTITY" <"$work/$part" >"$work/${part%.age}"
      rm "$work/$part"
      ;;
  esac
done

# Every check before the first change.
tables() {
  psql "$(db_url "$1")" -tAqc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')"
}
exists() { [ "$(psql "$admin" -tAqc "select 1 from pg_database where datname = '$1'")" = 1 ]; }
target() { # the database a dump goes into
  case ${1#"${prefix}-${stamp}"} in
    .dump) echo "$main" ;;
    *) name=${1#"${prefix}-${stamp}."} && echo "${name%.dump}" ;;
  esac
}
dumps=$(cd "$work" && ls -1 "${prefix}-${stamp}".*dump 2>/dev/null)
for dump in $dumps; do
  pg_restore --list "$work/$dump" >/dev/null || fail "$dump doesn't read as a dump"
  db=$(target "$dump")
  if exists "$db" && [ "$(tables "$db")" != 0 ] && [ "$replace" != yes ]; then
    fail "the database $db has tables: restore into an empty one, or set RESTORE_REPLACE=yes to replace it"
  fi
done
archive="$work/${prefix}-${stamp}.files.tar.gz"
files_dir=""
stage_name=""
if [ -f "$archive" ]; then
  if [ -n "${RESTORE_FILES_DIR:-}" ]; then
    files_dir=${RESTORE_FILES_DIR%/}
    files_dir=${files_dir:-/}
    if [ -n "$(ls -A "$files_dir" 2>/dev/null)" ] && [ "$replace" != yes ]; then
      fail "$RESTORE_FILES_DIR has files: set RESTORE_REPLACE=yes to replace them"
    fi
    mkdir -p "$files_dir"
    # Single-pass validate + extract into a sibling staging dir on the same filesystem so swap is instant
    # and neither existing files nor databases are modified if the archive is corrupt.
    stage=$(mktemp -d "${files_dir}/.restore-staging.XXXXXX")
    stage_name=${stage##*/}
    tar -xzf "$archive" -C "$stage" || fail "${prefix}-${stamp}.files.tar.gz doesn't read as an archive"
  else
    gzip -t "$archive" || fail "${prefix}-${stamp}.files.tar.gz doesn't read as an archive"
  fi
fi

for dump in $dumps; do
  db=$(target "$dump")
  if exists "$db"; then psql "$admin" -qc "drop database \"$db\" with (force)"; fi
  psql "$admin" -qc "create database \"$db\""
  # Owned by this server's user, whatever the old one was called.
  pg_restore --exit-on-error --no-owner --dbname="$(db_url "$db")" "$work/$dump"
  say "$db restored from $dump"
done
if [ -f "$archive" ]; then
  if [ -n "$stage" ]; then
    find "$files_dir" -mindepth 1 -maxdepth 1 ! -name "$stage_name" -exec rm -rf {} +
    find "$stage" -mindepth 1 -maxdepth 1 -exec mv {} "$files_dir/" \;
    rmdir "$stage"
    stage=""
    say "files restored into $RESTORE_FILES_DIR"
  else
    say "${prefix}-${stamp}.files.tar.gz not restored: set RESTORE_FILES_DIR to the files volume"
  fi
fi
if [ -f "$work/${prefix}-${stamp}.secret" ]; then
  if [ -n "${RESTORE_SECRET_FILE:-}" ]; then
    cp "$work/${prefix}-${stamp}.secret" "$RESTORE_SECRET_FILE"
    say "the master secret is in $RESTORE_SECRET_FILE: DOUGBOT_SECRET in .env must be this one"
  else
    say "the backup has the master secret: set RESTORE_SECRET_FILE to have it written"
  fi
fi
say "${prefix}-${stamp} restored"

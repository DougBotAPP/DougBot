#!/bin/sh
# The `backup` service of docker-compose.yml: every day at 03:00 UTC (or every BACKUP_INTERVAL_HOURS
# hours from then), a backup of the instance to an S3-compatible bucket, deleting backups older than
# BACKUP_RETENTION_DAYS (14 by default). With BACKUP_AGE_RECIPIENT set, an age public key, every part
# is encrypted to it before it leaves the server, and the bucket alone is not enough to read it. Settings
# and the restore (deploy/backup/restore.sh): https://dougbot.app/docs/install-on-a-server#backups
#   backup.sh             the schedule (what the service runs)
#   backup.sh now         one backup, right away
#   backup.sh list        the backups in the bucket
#   backup.sh fetch NAME  one part of one, to stdout
#
# One backup is the parts of one stamp, each named dougbot-<stamp>…: the app's database
# (dougbot-<stamp>.dump), the WhatsApp gateway's databases on the same Postgres
# (dougbot-<stamp>.evogo_auth.dump, …), the files volume at BACKUP_FILES_DIR (dougbot-<stamp>.files.tar.gz)
# and, with BACKUP_SECRET=on and an age key only, the master secret (dougbot-<stamp>.secret.age).
set -eu

if [ -z "${S3_BACKUP_BUCKET:-}" ]; then
  echo "backup: off, S3_BACKUP_BUCKET is not set (https://dougbot.app/docs/install-on-a-server#backups)" >&2
  # The service idles instead of exiting, which restart: unless-stopped would turn into a loop.
  [ "$#" -gt 0 ] || exec sleep infinity
  exit 1
fi

# rclone set up from the environment alone: no config file, and no secret on a command line.
export RCLONE_CONFIG=/dev/null
export RCLONE_S3_PROVIDER="${S3_PROVIDER:-Cloudflare}"
export RCLONE_S3_ENDPOINT="${S3_ENDPOINT:-}"
export RCLONE_S3_REGION="${S3_REGION:-auto}"
export RCLONE_S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-}"
export RCLONE_S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-}"
# A key limited to one bucket can't list or create buckets.
export RCLONE_S3_NO_CHECK_BUCKET=true
bucket=":s3:${S3_BACKUP_BUCKET}"
tmp=${TMPDIR:-/tmp}

# This service's backups only, at the top of the bucket: anything else there is left alone. Every part
# counts, encrypted (.age) or not, so a bucket that switches encryption keeps its retention.
dumps() {
  rclone "$@" --max-depth 1 --include 'dougbot-*.dump' --include 'dougbot-*.dump.age' \
    --include 'dougbot-*.tar.gz' --include 'dougbot-*.tar.gz.age' --include 'dougbot-*.secret.age' "$bucket"
}

# Another database of the same server: DATABASE_URL with its name changed.
db_url() {
  base=${DATABASE_URL%%\?*}
  query=
  case $DATABASE_URL in *\?*) query="?${DATABASE_URL#*\?}" ;; esac
  printf '%s/%s%s' "${base%/*}" "$1" "$query"
}

# Multi-threaded fast gzip when pigz is available (10x+ faster on media volumes), else fast single-threaded gzip -1.
# Preserves standard .tar.gz output so restore.sh (`gzip -t` / `tar -xzf`) remains 100% compatible.
compress_files() {
  if command -v pigz >/dev/null 2>&1; then
    pigz -1
  else
    gzip -1
  fi
}

# True when `rclone` supports streaming uploads via `rcat` (0 MB temp disk).
can_rcat() {
  [ -n "$(rclone rcat --help 2>/dev/null || true)" ]
}

# upload FILE NAME: FILE (removed after) as NAME in the bucket, encrypted to BACKUP_AGE_RECIPIENT when set.
# Streams age encryption straight into `rclone rcat` when supported to avoid creating a 2nd copy in $tmp.
upload() {
  file=$1
  name=$2
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    # Only the public key sits on this server: the part is readable where the private key is, not here.
    name="${name}.age"
    if can_rcat; then
      err="$tmp/dougbot.upload.err.$$"
      rm -f "$err"
      ok=0
      if { age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" <"$file" || echo age >"$err"; } |
        rclone rcat "${bucket}/${name}"; then
        ok=1
      fi
      if [ "$ok" -ne 1 ] || [ -s "$err" ]; then
        rm -f "$err"
        rclone deletefile "${bucket}/${name}" 2>/dev/null || true
        return 1
      fi
      rm -f "$err" "$file"
      echo "backup: ${name} uploaded"
      return 0
    fi
    age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" <"$file" >"${file}.age" || return 1
    rm "$file"
    file="${file}.age"
  fi
  # rclone fails unless the uploaded object's size and checksum match the file.
  rclone copyto "$file" "${bucket}/${name}" || return 1
  rm "$file"
  echo "backup: ${name} uploaded"
}

# stream_files DIR NAME: archives DIR (without ./.tmp) as .tar.gz, optionally encrypts with age, and streams straight
# into `rclone rcat` (0 MB $tmp disk) when supported; falls back to a single temp file for `rclone copyto`.
stream_files() {
  dir=$1
  name=$2
  if [ ! -r "$dir" ] || [ ! -x "$dir" ]; then
    return 1
  fi
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    name="${name}.age"
  fi
  err="$tmp/dougbot.files.err.$$"
  rm -f "$err"
  if can_rcat; then
    ok=0
    if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
      if (umask 077 &&
        { tar -cf - --exclude=./.tmp -C "$dir" . || echo tar >"$err"; } |
        { compress_files || echo compress >"$err"; } |
        { age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" || echo age >"$err"; } |
        rclone rcat "${bucket}/${name}"); then
        ok=1
      fi
    else
      if (umask 077 &&
        { tar -cf - --exclude=./.tmp -C "$dir" . || echo tar >"$err"; } |
        { compress_files || echo compress >"$err"; } |
        rclone rcat "${bucket}/${name}"); then
        ok=1
      fi
    fi
    if [ "$ok" -ne 1 ] || [ -s "$err" ]; then
      rm -f "$err"
      rclone deletefile "${bucket}/${name}" 2>/dev/null || true
      return 1
    fi
    rm -f "$err"
    echo "backup: ${name} uploaded"
    return 0
  fi
  out="$tmp/dougbot.files.tar.gz"
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    out="${out}.age"
  fi
  rm -f "$out"
  ok=0
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    if (umask 077 &&
      { tar -cf - --exclude=./.tmp -C "$dir" . || echo tar >"$err"; } |
      { compress_files || echo compress >"$err"; } |
      age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" >"$out"); then
      ok=1
    fi
  else
    if (umask 077 &&
      { tar -cf - --exclude=./.tmp -C "$dir" . || echo tar >"$err"; } |
      compress_files >"$out"); then
      ok=1
    fi
  fi
  if [ "$ok" -ne 1 ] || [ -s "$err" ] || ! rclone copyto "$out" "${bucket}/${name}"; then
    rm -f "$err" "$out"
    return 1
  fi
  rm -f "$err" "$out"
  echo "backup: ${name} uploaded"
}

case "${1:-}" in
  now)
    stamp=$(date -u +%Y%m%d-%H%M%S)
    failed=0
    echo "backup: dumping the database to dougbot-${stamp}.dump"
    (umask 077 && pg_dump --format=custom --file="$tmp/dougbot.dump" "$DATABASE_URL")
    upload "$tmp/dougbot.dump" "dougbot-${stamp}.dump"

    # The WhatsApp gateway's databases (evogo_auth, evogo_users), which hold its numbers' sessions.
    if ! others=$(psql "$DATABASE_URL" -tAqc "select datname from pg_database where datname like 'evogo\_%' order by 1"); then
      echo "backup: couldn't list the WhatsApp gateway's databases" >&2
      failed=$((failed + 1))
      others=
    fi
    for db in $others; do
      if (umask 077 && pg_dump --format=custom --file="$tmp/dougbot.$db.dump" "$(db_url "$db")") &&
        upload "$tmp/dougbot.$db.dump" "dougbot-${stamp}.$db.dump"; then :; else
        rm -f "$tmp/dougbot.$db.dump" "$tmp/dougbot.$db.dump.age"
        echo "backup: couldn't back up the database $db" >&2
        failed=$((failed + 1))
      fi
    done

    # The files volume (uploaded files, with the app's FILES_DIR), when it is mounted and holds any. One this
    # service can't read fails aloud, never as an empty volume. Without .tmp, the app's uploads under way
    # (apps/server/src/temp-dir.ts): gigabytes that mean nothing to another server.
    files=${BACKUP_FILES_DIR:-/data/files}
    if [ "${BACKUP_FILES:-on}" != off ] && [ -d "$files" ] && { [ ! -r "$files" ] || [ ! -x "$files" ] || [ -n "$(ls -A "$files")" ]; }; then
      if stream_files "$files" "dougbot-${stamp}.files.tar.gz"; then :; else
        rm -f "$tmp/dougbot.files.tar.gz" "$tmp/dougbot.files.tar.gz.age"
        echo "backup: couldn't back up the files in $files (readable by this service's user? the compose file runs it as the app's)" >&2
        failed=$((failed + 1))
      fi
    fi

    # The master secret, which every key stored in the database needs: only encrypted, never in clear.
    if [ "${BACKUP_SECRET:-off}" = on ]; then
      secret=${DOUGBOT_SECRET:-${AGENTES_SECRET:-}}
      if [ -z "${BACKUP_AGE_RECIPIENT:-}" ]; then
        echo "backup: BACKUP_SECRET=on needs BACKUP_AGE_RECIPIENT: the secret never leaves in clear, so it is not backed up" >&2
      elif [ -z "$secret" ]; then
        echo "backup: BACKUP_SECRET=on, but this service has no DOUGBOT_SECRET: the secret is not backed up" >&2
      elif (umask 077 && printf '%s\n' "$secret" | age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" >"$tmp/dougbot.secret.age") &&
        rclone copyto "$tmp/dougbot.secret.age" "${bucket}/dougbot-${stamp}.secret.age"; then
        rm -f "$tmp/dougbot.secret.age"
        echo "backup: dougbot-${stamp}.secret.age uploaded"
      else
        rm -f "$tmp/dougbot.secret.age"
        echo "backup: couldn't back up the secret" >&2
        failed=$((failed + 1))
      fi
    fi

    dumps delete --min-age "${BACKUP_RETENTION_DAYS:-14}d"
    if [ "$failed" -gt 0 ]; then
      echo "backup: dougbot-${stamp} is missing $failed part(s), see above" >&2
      exit 1
    fi
    echo "backup: dougbot-${stamp} complete"
    ;;
  list)
    dumps lsl
    ;;
  fetch)
    exec rclone cat "${bucket}/${2:?usage: backup.sh fetch NAME}"
    ;;
  "")
    hours=${BACKUP_INTERVAL_HOURS:-24}
    case $hours in
      *[!0-9]* | 0*)
        echo "backup: BACKUP_INTERVAL_HOURS=${hours} is not a whole number of hours, so one dump a day" >&2
        hours=24
        ;;
    esac
    # A dump at start, unless the last one is younger than the interval plus 2 hours: each restart or
    # upgrade would take another, and a migration waits for a dump to finish. A listing that fails
    # counts as none.
    if [ -z "$(dumps lsf --files-only --max-age "$((hours + 2))h" || true)" ]; then
      "$0" now || echo "backup: failed, next try at the next scheduled dump" >&2
    fi
    period=$((hours * 3600))
    while :; do
      now=$(date -u +%s)
      # At 03:00 UTC and every period from then. In the background, so a stop signal ends the wait at
      # once instead of after the sleep.
      sleep $((period - (now - 10800) % period)) &
      wait $!
      "$0" now || echo "backup: failed, next try at the next scheduled dump" >&2
    done
    ;;
  *)
    echo "usage: backup.sh [now | list | fetch NAME]" >&2
    exit 2
    ;;
esac

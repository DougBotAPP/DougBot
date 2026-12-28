#!/bin/sh
# DougBot's updater (docs/adr/doug-0077-self-host-updates.md): the compose file's `updater` service, keeping a
# self-hosted server on the version dougbot.app runs. Every AUTO_UPDATE_EVERY minutes it pulls the app's image; when
# that brings a new one it dumps the database, downloads the compose file again, migrates while the running version
# still serves, announces the restart (SIGUSR2, docs/adr/doug-0005: agents stop at their next step), swaps the app
# once nothing long runs and goes back to the version before when the new one isn't healthy (with the dump restored
# when it migrated), never trying that one again.
#
# This file travels inside docker-compose.yml (the `updater-script` config, which people download alone):
# `bun run sync:updater` copies it there after every change. POSIX sh and busybox: it runs in the docker:cli image.
# The same on every machine Docker runs DougBot on: Linux, a Mac (Docker Desktop, OrbStack, Colima) and Windows
# (Docker Desktop, from WSL 2 or from PowerShell).
set -u

EVERY=${AUTO_UPDATE_EVERY:-5}
COMPOSE_URL=${AUTO_UPDATE_COMPOSE_URL:-https://dougbot.app/install/docker-compose.yml}
REF=${UPDATER_IMAGE:-ghcr.io/dougbotapp/dougbot:latest}
STATE=${UPDATER_STATE:-/state}
MOUNT=${UPDATER_PROJECT:-/project}
APP=${UPDATER_APP_URL:-http://dougbot:3000}
# The server lets go of a hold nobody followed with a restart after 30 minutes (RESTART_HOLD_MAX_MS).
HOLD_MAX=${UPDATER_HOLD_MAX:-1800}
TICK=${UPDATER_TICK:-10}
# The dumps taken before each migration, in this service's volume: how many stay, and whether a version
# that migrated and isn't healthy has the dump restored before the version before comes back.
KEEP_DUMPS=${AUTO_UPDATE_KEEP_DUMPS:-3}
# At least the one just taken, which a rollback needs.
case $KEEP_DUMPS in *[!0-9]* | 0*) KEEP_DUMPS=3 ;; esac
RESTORE=${AUTO_UPDATE_RESTORE:-on}
# The hours it may update in, HH:MM-HH:MM in UTC (this image has no time zones); empty: any hour.
WINDOW=${AUTO_UPDATE_WINDOW:-}

say() { printf '%s updater: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
short() { id=${1#sha256:}; printf '%.12s' "$id"; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Minutes since midnight of an HH:MM, without the leading zero that arithmetic reads as octal.
minutes() {
  hh=${1%%:*} mm=${1##*:}
  echo $((${hh#0} * 60 + ${mm#0}))
}
window_valid() { printf '%s' "$WINDOW" | grep -qxE '([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]'; }
# Whether an update may start now. A window past midnight (23:00-04:00) wraps; one that doesn't read is no window,
# and the log says so at start: a typo never leaves a server without updates.
in_window() {
  if [ -z "$WINDOW" ] || ! window_valid; then return 0; fi
  from=$(minutes "${WINDOW%%-*}") to=$(minutes "${WINDOW##*-}") at=$(minutes "${UPDATER_NOW:-$(date -u +%H:%M)}")
  if [ "$from" -le "$to" ]; then
    [ "$at" -ge "$from" ] && [ "$at" -lt "$to" ]
  else
    [ "$at" -ge "$from" ] || [ "$at" -lt "$to" ]
  fi
}

# Compose as the person runs it: their project, files and directory, read from this container's own labels. The
# directory is mounted at MOUNT and reached by its path on the host, so the paths Compose hands Docker are the host's.
self=${UPDATER_SELF:-$(hostname)}
label() { docker inspect --format "{{index .Config.Labels \"com.docker.compose.$1\"}}" "$self" 2>/dev/null; }
project=$(label project)
workdir=$(label project.working_dir)
files=$(label project.config_files)
if [ -z "$project" ] || [ -z "$workdir" ] || [ -z "$files" ]; then
  say "not started by Docker Compose, nothing to update"
  exec sleep 2147483647
fi
# Docker Desktop on Windows, run from PowerShell or cmd: the paths are the Windows side's (C:\Users\…), which only the
# Windows CLI translates. The directory is then reached at MOUNT itself: no service but this one mounts a path of it.
windows=
case $workdir in
[A-Za-z]:[\\/]* | \\\\*)
  windows=1
  list=
  rest=$files,
  while [ -n "$rest" ]; do
    one=${rest%%,*}
    rest=${rest#*,}
    one=$(printf '%s' "$one" | tr '\134' /)
    list=${list:+$list,}$MOUNT/${one##*/}
  done
  files=$list
  workdir=$MOUNT
  ;;
esac
if [ "$workdir" != "$MOUNT" ] && [ ! -e "$workdir" ]; then
  mkdir -p "$(dirname "$workdir")" && ln -s "$MOUNT" "$workdir"
fi
cd "$workdir" || exit 1
COMPOSE_PROJECT_NAME=$project
COMPOSE_FILE=$files
COMPOSE_PATH_SEPARATOR=,
export COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PATH_SEPARATOR
main_file=${files%%,*}
mkdir -p "$STATE"

# Every core service except this one, the meeting sidecars (updated in their own idle-only pass, doug-0126) and the
# WhatsApp gateway (its own pass below).
services() { docker compose config --services | grep -vxE 'updater|meeting-bot|meeting-egress|whatsapp|whatsapp-db'; }

# The WhatsApp gateway, on in every install (docs/adr/doug-0001-whatsapp-numbers.md, addendum 2026-12-10), comes up
# after the app in a pass of its own: a gateway that doesn't start never sends the app back to the version before.
update_whatsapp() {
  if ! docker compose config --services | grep -qx whatsapp; then return 0; fi
  # `up` alone starts the image already here: a gateway on :latest would stay on the day it was installed.
  docker compose pull --quiet whatsapp >/dev/null 2>&1 ||
    say "couldn't pull a new WhatsApp gateway image, starting the one already here"
  docker compose up --detach whatsapp >/dev/null 2>&1 ||
    say "the WhatsApp gateway didn't start, the app stays on the new version: docker compose logs whatsapp"
}

# Running containers in this compose project (`<id> <service>` per line), queried once per tick without parsing YAML.
project_containers() {
  docker ps --filter "label=com.docker.compose.project=$project" --filter "status=running" \
    --format '{{.ID}} {{.Label "com.docker.compose.service"}}' 2>/dev/null
}
container_of() {
  printf '%s\n' "$1" | awk -v s="$2" '$2 == s { print $1; exit }'
}

# Meeting sidecars update in a separate non-blocking pass only when idle (0 active calls), never rolling back `dougbot`.
meeting_services() { docker compose config --services | grep -xE 'meeting-bot|meeting-egress' || true; }

# The bot's image has bun and no wget: bun asks its /health.
meeting_busy() {
  case $(docker compose exec -T meeting-bot bun -e "fetch('http://127.0.0.1:8092/health', { signal: AbortSignal.timeout(3000) }).then(async (r) => console.log(await r.text()), () => {})" 2>/dev/null </dev/null) in
  *'"busy":true'*) return 0 ;;
  esac
  return 1
}

# `up` alone starts the image already here, so a new one is pulled first unless `check_meetings` already pulled it.
# What a call put off, or what failed, stays written down for the next look.
update_meetings() {
  already_pulled=${1:-}
  if [ -n "$already_pulled" ]; then
    meeting_svcs=$already_pulled
  else
    meeting_svcs=$(meeting_services)
  fi
  if [ -z "$meeting_svcs" ]; then return 0; fi
  : >"$STATE/meetings"
  if [ -z "$already_pulled" ]; then
    # shellcheck disable=SC2086 # one word per service
    docker compose pull --quiet $meeting_svcs >/dev/null 2>&1 || true
  fi
  if meeting_busy; then
    say "meeting-bot is in a call: its update waits until the call ends"
    return 0
  fi
  # shellcheck disable=SC2086 # one word per service
  if docker compose up --detach --no-deps $meeting_svcs >/dev/null 2>&1; then
    rm -f "$STATE/meetings"
  else
    say "meeting sidecars didn't update; the app stays on the new version"
  fi
}

# Their images go out on their own, some minutes after the app's: every look checks them too, and leaves alone the
# ones somebody stopped.
check_meetings() {
  ps_list=${1:-}
  pulled_svcs=
  if [ -n "$ps_list" ]; then
    found_svcs=$(printf '%s\n' "$ps_list" | awk '$2 == "meeting-egress" || $2 == "meeting-bot" { print $2 }')
  else
    found_svcs=$(meeting_services)
  fi
  for svc in $found_svcs; do
    if [ -n "$ps_list" ]; then
      sidecar=$(container_of "$ps_list" "$svc")
    else
      sidecar=$(docker compose ps --quiet "$svc" 2>/dev/null)
    fi
    if [ -z "$sidecar" ]; then continue; fi
    sidecar_ref=$(docker inspect --format '{{.Config.Image}}' "$sidecar" 2>/dev/null) || continue
    docker pull --quiet "$sidecar_ref" >/dev/null 2>&1 || true
    pulled_svcs="${pulled_svcs:+$pulled_svcs }$svc"
    sidecar_new=$(docker image inspect --format '{{.Id}}' "$sidecar_ref" 2>/dev/null) || continue
    if [ "$(docker inspect --format '{{.Image}}' "$sidecar" 2>/dev/null)" != "$sidecar_new" ]; then : >"$STATE/meetings"; fi
  done
  if [ -e "$STATE/meetings" ]; then update_meetings "$pulled_svcs"; fi
}

# The app is back once /api/health answers; announced, it says `restart: ready` once nothing long runs there.
health() { wget -q -T 5 -O - "$APP/api/health" 2>/dev/null; }

hold_for_restart() {
  container=$1
  # Sent from inside the container. `docker kill` with a signal marks it as stopped by hand (the image names no
  # STOPSIGNAL for dockerd to tell them apart), and `restart: unless-stopped` then leaves it down after a reboot or
  # a crash should this update be cut short. PID 1 is Docker's init (`init: true`), which passes it to the server.
  if ! docker exec "$container" sh -c 'kill -USR2 1' >/dev/null 2>&1; then
    say "couldn't announce the restart, swapping now"
    return
  fi
  waited=0
  while [ "$waited" -lt "$HOLD_MAX" ]; do
    case $(health) in
    *'"restart":"ready"'*) return ;;
    esac
    sleep "$TICK"
    waited=$((waited + TICK))
  done
  say "agents still at work after $((HOLD_MAX / 60)) minutes, swapping now"
}

# The new compose file in place of the old, kept only when Compose reads it. It is downloaded into this service's own
# volume and written over the old file in place, so the file keeps its owner and mode: the directory is often a
# person's, not root's, and a file there is written only with DAC_OVERRIDE (the compose file's cap_add).
fresh_compose() {
  if [ "$(lower "$COMPOSE_URL")" = off ]; then return 0; fi
  fresh=$STATE/compose.new
  if ! wget -q -T 30 -O "$fresh" "$COMPOSE_URL" || ! grep -q '^services:' "$fresh"; then
    rm -f "$fresh"
    say "couldn't download the compose file from $COMPOSE_URL, keeping this one"
    return 0
  fi
  if cmp -s "$fresh" "$main_file"; then
    rm -f "$fresh"
    return 0
  fi
  if ! cat "$fresh" >"$main_file" 2>/dev/null; then
    rm -f "$fresh"
    cat "$STATE/compose.previous" >"$main_file" 2>/dev/null
    say "couldn't write the new compose file over $main_file, keeping this one: download it there by hand from $COMPOSE_URL and run docker compose up -d"
    return 0
  fi
  rm -f "$fresh"
  if ! docker compose config --quiet; then
    cp "$STATE/compose.previous" "$main_file"
    say "the new compose file doesn't read with this .env, keeping the one before"
  fi
}

# This service runs the old script until it is recreated, which it can't do to itself: a container of the same
# image does it a moment later, with the host's directory at its own path.
swap_self() {
  if [ -n "$windows" ]; then
    say "the updater itself changed: docker compose up -d, on this computer, starts the new one"
    return
  fi
  image=$(docker inspect --format '{{.Config.Image}}' "$self")
  socket=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/run/docker.sock"}}{{.Source}}{{end}}{{end}}' "$self")
  docker run --detach --rm --volume "${socket:-/var/run/docker.sock}:/var/run/docker.sock" \
    --volume "$workdir:$workdir" --workdir "$workdir" \
    --env COMPOSE_PROJECT_NAME --env COMPOSE_FILE --env COMPOSE_PATH_SEPARATOR \
    --entrypoint sh "$image" -c 'sleep 3; docker compose up --detach --no-deps updater' >/dev/null ||
    say "couldn't restart the updater on the new compose file: docker compose up -d does it"
}

# Each new version leaves the one before as an untagged image of ~1.3 GB that nothing removes: only after a
# swap that worked, and only DougBot's own images, by the label the Dockerfile sets. The version before keeps a tag of
# this machine first, `dougbot-previous:latest` (as deploy/update/doug-update.sh names it), so going back to it by hand
# needs no download: only the ones before that go. `prune` without `-a` takes untagged images alone, and never one a
# container uses, stopped or not. A tag that fails prunes nothing.
PREVIOUS=dougbot-previous:latest
prune_old() {
  running=$1
  if ! docker tag "$running" "$PREVIOUS" >/dev/null 2>&1; then
    say "couldn't keep $(short "$running") as $PREVIOUS, so no old image is removed"
    return
  fi
  printf '%s\n' "$running" >"$STATE/previous"
  say "the version before stays here as $PREVIOUS: DOUGBOT_IMAGE=$PREVIOUS in .env and docker compose up -d go back to it, after restoring $dump when this version's migrations are new to it"
  docker image prune --force --filter "label=org.opencontainers.image.source=https://github.com/DougBotAPP/dougbot" >/dev/null 2>&1 ||
    say "couldn't remove the old DougBot images: docker image prune frees the space"
}

# The app's database as the postgres service names it (POSTGRES_USER, POSTGRES_DB: an older install chose others).
in_db() { docker compose exec -T postgres sh -c "$1"; }

# How many migrations the database has applied: a version refuses to start on a database with more than it knows
# (packages/db/src/migration-guard.ts, `newer`). Empty when it can't be read.
applied() {
  # shellcheck disable=SC2016 # in_db expands the database settings inside the postgres container
  in_db 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAqc "select count(*) from drizzle.__drizzle_migrations"' 2>/dev/null </dev/null |
    tr -d '[:space:]'
}

# The whole database before the migration, as the running version left it: only a whole dump is kept, and
# only the last KEEP_DUMPS of them. Readable by root alone: it holds every message.
dump_before() {
  dump=
  # A database outside this compose file (DATABASE_URL in .env and no postgres service) is backed up where it is.
  if ! docker compose config --services | grep -qx postgres; then
    say "no postgres service here: the migration goes ahead without a dump, back the database up where it runs"
    return 0
  fi
  mkdir -p "$STATE/backups"
  dump=$STATE/backups/dougbot-$(date -u +%Y%m%d-%H%M%S)-before-$(short "$1").dump
  # shellcheck disable=SC2016 # in_db expands the database settings inside the postgres container
  if ! (umask 077 && in_db 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' >"$dump.part" </dev/null) ||
    [ ! -s "$dump.part" ]; then
    rm -f "$dump.part"
    return 1
  fi
  mv "$dump.part" "$dump"
  # shellcheck disable=SC2012 # names of our own making, without spaces
  ls -1t "$STATE"/backups/dougbot-*.dump 2>/dev/null | tail -n +$((KEEP_DUMPS + 1)) | while read -r old; do rm -f "$old"; done
  say "the database is saved in $dump (the last $KEEP_DUMPS kept)"
}

# What a person does when the version before can't come back by itself.
by_hand() {
  say "to go back to $(short "$running") by hand: docker compose stop dougbot, docker compose exec -T updater cat $dump > dougbot.dump, restore it as SELF_HOSTING.md says (Backups and restore), then DOUGBOT_IMAGE=$running docker compose up -d"
}

# The dump restored into a database of its own, which then takes the app's database's name in one transaction: the
# database the new version migrated stays beside it, renamed, with what was written since the dump. A restore that
# fails leaves the app's database as it was (the caller starts the app stopped here again).
restore_dump() {
  docker compose stop dougbot >/dev/null 2>&1
  stamp=$(date -u +%Y%m%d%H%M%S)
  # shellcheck disable=SC2016 # expanded in the postgres container, where the dump comes in on stdin
  aside=$(in_db 'set -e; u=$POSTGRES_USER; db=$POSTGRES_DB; aside=${db}_rolled_back_'"$stamp"'
    dropdb -U "$u" --if-exists "${db}_restoring"; createdb -U "$u" "${db}_restoring"
    pg_restore -U "$u" -d "${db}_restoring" --exit-on-error
    psql -U "$u" -d postgres -v ON_ERROR_STOP=1 -q -o /dev/null \
      -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '\''$db'\'' and pid <> pg_backend_pid()" \
      -c "alter database \"$db\" rename to \"$aside\"; alter database \"${db}_restoring\" rename to \"$db\""
    printf %s "$aside"' <"$dump" 2>/dev/null) || return 1
  say "restored the database from $dump; the one $(short "$new") migrated stays as ${aside:-a database of its own} (dropdb it once nothing in it is missed)"
}

update() {
  container=$1 running=$2 new=$3
  say "new version $(short "$new") (this server runs $(short "$running")): updating"
  # Before anything changes: without a dump, a version that migrates and then isn't healthy has nothing to go back
  # to, as a version refuses a database a newer one migrated. Tried again at the next look.
  if ! dump_before "$new"; then
    say "couldn't back the database up before migrating (docker compose logs postgres, free space): not updating, trying again in $EVERY minutes"
    return
  fi
  before=$(applied)
  cp "$main_file" "$STATE/compose.previous"
  fresh_compose
  # Before the swap, so a migration that fails leaves the running version serving.
  if ! docker compose run --rm --no-deps -T dougbot migrate; then
    cp "$STATE/compose.previous" "$main_file"
    printf '%s\n' "$new" >"$STATE/skip"
    say "the migration failed: this server stays on $(short "$running") and won't try $(short "$new") again"
    return
  fi
  hold_for_restart "$container"
  # Past the image's health check start period (120 s, Dockerfile): a slow boot isn't a broken version.
  # shellcheck disable=SC2046 # one word per service
  # A service the new file renamed leaves its old container behind, holding the old one's port: it goes.
  if docker compose up --detach --remove-orphans --wait --wait-timeout 150 $(services); then
    rm -f "$STATE/skip"
    say "updated to $(short "$new")"
    prune_old "$running"
    update_whatsapp
    update_meetings
    if ! cmp -s "$STATE/compose.previous" "$main_file"; then swap_self; fi
    return
  fi
  docker compose logs --no-color --tail 50 dougbot || true
  say "$(short "$new") is not healthy, going back to $(short "$running")"
  cp "$STATE/compose.previous" "$main_file"
  printf '%s\n' "$new" >"$STATE/skip"
  # The version before refuses a database with migrations it doesn't know: started on it, it would only restart
  # over and over. Unless the migration added none, the dump goes back in first.
  after=$(applied)
  if [ -n "$dump" ] && { [ -z "$before" ] || [ "$before" != "$after" ]; }; then
    if [ "$(lower "$RESTORE")" = off ]; then
      say "$(short "$new") migrated the database, which $(short "$running") can't open, and AUTO_UPDATE_RESTORE=off: this server stays on $(short "$new")"
      by_hand
      return
    fi
    if ! restore_dump; then
      # The container of the new version, still the one that fits the database: unhealthy serves more than stopped.
      docker compose start dougbot >/dev/null 2>&1 || say "couldn't start dougbot again: docker compose logs dougbot"
      say "couldn't restore $dump: this server stays on $(short "$new"), whose migrations $(short "$running") can't open"
      by_hand
      return
    fi
  fi
  # shellcheck disable=SC2046 # one word per service
  DOUGBOT_IMAGE=$running docker compose up --detach --remove-orphans --wait --wait-timeout 150 $(services) ||
    say "the version before is not healthy either"
}

# A digest, a version tag or an image of this machine holds that version (SELF_HOSTING.md, Upgrades); the app's
# notice reads DOUGBOT_IMAGE the same way (heldImage, packages/engine/src/server-latest.ts).
held() {
  case $REF in
  *@*) return 0 ;;
  */*) ;;
  *) return 0 ;;
  esac
  case ${REF##*/} in
  *:latest | *:edge) return 1 ;;
  *:*) return 0 ;;
  esac
  return 1
}

check() {
  if [ "$(lower "${AUTO_UPDATE:-on}")" = off ]; then return; fi
  if held; then return; fi
  if ! in_window; then return; fi
  ps_list=$(project_containers)
  container=$(container_of "$ps_list" dougbot)
  if [ -z "$container" ]; then
    container=$(docker compose ps --quiet dougbot 2>/dev/null)
  fi
  if [ -z "$container" ]; then return; fi
  running=$(docker inspect --format '{{.Image}}' "$container") || return
  if ! docker pull --quiet "$REF" >/dev/null; then
    say "couldn't reach $REF, trying again in $EVERY minutes"
    return
  fi
  new=$(docker image inspect --format '{{.Id}}' "$REF") || return
  if [ "$new" = "$running" ]; then
    check_meetings "$ps_list"
    return
  fi
  if [ -f "$STATE/skip" ] && [ "$(cat "$STATE/skip")" = "$new" ]; then return; fi
  update "$container" "$running" "$new"
}

if [ "$(lower "${AUTO_UPDATE:-on}")" = off ]; then
  say "off (AUTO_UPDATE=off in .env)"
elif held; then
  say "not updating: DOUGBOT_IMAGE holds this server on $REF. For new versions again, remove the DOUGBOT_IMAGE line from .env and run docker compose pull && docker compose up -d"
else
  say "on: looking for a new version of $REF every $EVERY minutes${WINDOW:+, updating only in $WINDOW UTC}"
  if [ -n "$WINDOW" ] && ! window_valid; then
    say "AUTO_UPDATE_WINDOW=$WINDOW isn't HH:MM-HH:MM (02:00-05:00, in UTC): ignored, updates come at any hour"
  fi
fi
if [ -n "${UPDATER_ONCE:-}" ]; then
  check
  exit 0
fi
sleep 60
while :; do
  check
  sleep $((EVERY * 60))
done

#!/bin/sh
# DougBot's updater for a docker-compose install (docs/adr/doug-0063-update-from-the-app.md).
#
# It carries out the update the installation's owner asks for in the app: the server can't replace its own
# container, so it leaves a request in its files volume and this script, run every minute by a systemd timer,
# picks it up. One update: a database backup, the new image pulled, the server told to stop at a stopping point
# (ADR doug-0005: no agent's turn cut in half), the container swapped, and the old image back if the new one
# doesn't come up healthy in 3 minutes, with the backup restored first when the new one had migrated the database
# (a version refuses a database a newer one migrated; docs/adr/doug-0077-self-host-updates.md).
#
#   sudo sh doug-update.sh install   # in the folder with docker-compose.yml and .env: the timer, every minute
#   sudo sh doug-update.sh now       # update right away, whatever the app says
#   sh doug-update.sh run            # one pass (what the timer runs)
#   sudo sh doug-update.sh uninstall
#
# It answers the app every minute (the heartbeat that turns the button on) and writes nothing but its own folder
# in the files volume, `backups/` and `update.log` here.
set -u

DIR=${DOUG_DIR:-$(cd "$(dirname "$0")" && pwd)}
SERVICE= # the app's service in docker-compose.yml (`discover_app` or `app_service`)
APP_CID= # running app container ID discovered from Compose labels
NL='
'
LOG="$DIR/update.log"
HEALTH_WAIT=180        # seconds for the new container to become healthy
STOP_WAIT=$((15 * 60)) # seconds for the agents to reach a stopping point
UNIT=doug-update

# A setting of this folder's .env, without its quotes; empty when it isn't there.
setting() { sed -n "s/^$1=//p" "$DIR/.env" 2>/dev/null | tail -n1 | tr -d "\"'\r"; }
# How many backups stay (at least the one just made), and whether one is restored when a version that migrated isn't
# healthy: the same settings as the compose file's updater.
KEEP_BACKUPS=$(setting AUTO_UPDATE_KEEP_DUMPS)
case $KEEP_BACKUPS in '' | *[!0-9]* | 0*) KEEP_BACKUPS=7 ;; esac
RESTORE=$(setting AUTO_UPDATE_RESTORE)

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }
compose() { (cd "$DIR" && docker compose "$@"); }
# `dougbot`; an install made before that name keeps `agentes`.
app_service() { if compose config --services 2>/dev/null | grep -qx dougbot; then echo dougbot; else echo agentes; fi; }
# Fast path: find the running app container via Compose labels without parsing docker-compose.yml.
discover_app() {
  APP_CID=
  SERVICE=
  found=$(docker ps \
    --filter "label=com.docker.compose.project.working_dir=$DIR" \
    --filter "status=running" \
    --format '{{.ID}} {{.Label "com.docker.compose.service"}}' 2>/dev/null |
    awk '$2 == "dougbot" { print; ok=1; exit } $2 == "agentes" && !a { a=$0 } END { if (!ok && a) print a }')
  if [ -n "$found" ]; then
    APP_CID=${found%% *}
    SERVICE=${found#* }
    return 0
  fi
  return 1
}
in_app() {
  if [ -n "$APP_CID" ]; then
    docker exec "$APP_CID" sh -c "$1" </dev/null
  else
    compose exec -T "$SERVICE" sh -c "$1"
  fi
}
now_iso() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }

# The folder the server reads, inside its files volume (FILES_DIR in the container).
folder() {
  files=$(in_app 'printf %s "$FILES_DIR"' 2>/dev/null) || return 1
  [ -n "$files" ] || return 1
  printf '%s/.doug-update' "$files"
}

put() { # put <file> <json>
  in_app "mkdir -p '$F' && printf '%s' '$2' > '$F/$1.tmp' && mv '$F/$1.tmp' '$F/$1'" >/dev/null 2>&1
}

status() { # status <state> [from] [to]
  put status "{\"state\":\"$1\",\"at\":\"$(now_iso)\",\"from\":\"${2:-}\",\"to\":\"${3:-}\"}"
}

container() { compose ps -q "$SERVICE" 2>/dev/null | head -n1; }
commit_of() { # the DOUG_COMMIT an image carries
  docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null |
    sed -n 's/^DOUG_COMMIT=//p' | head -n1
}
# The database's own names (POSTGRES_USER, POSTGRES_DB), which an older install chose differently.
in_db() { compose exec -T postgres sh -c "$1"; }
# How many migrations the database has applied; empty when it can't be read.
applied() {
  in_db 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAqc "select count(*) from drizzle.__drizzle_migrations"' 2>/dev/null </dev/null |
    tr -d '[:space:]'
}

# The whole database as the running version left it. Only a whole dump is kept, readable by its owner alone: it holds
# every message.
backup() {
  DUMP=
  # A database outside this compose file (DATABASE_URL in .env and no postgres service) is backed up where it runs.
  services=$(compose config --services 2>/dev/null)
  if [ -n "$services" ] && ! printf '%s\n' "$services" | grep -qx postgres; then
    say "no postgres service here: updating without a backup, back the database up where it runs"
    return 0
  fi
  mkdir -p "$DIR/backups"
  DUMP="$DIR/backups/dougbot-$(date -u +%Y%m%d-%H%M%S)-before-${TO:-new}.dump"
  if ! (umask 077 && in_db 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$DUMP.part" 2>>"$LOG" </dev/null) || [ ! -s "$DUMP.part" ]; then
    rm -f "$DUMP.part"
    return 1
  fi
  mv "$DUMP.part" "$DUMP"
  ls -1t "$DIR"/backups/dougbot-*.dump 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f
}

# The backup restored into a database of its own, which then takes the app's database's name in one transaction: the
# one the new version migrated stays beside it, renamed, with what was written since. A restore that fails leaves the
# app's database as it was.
restore() {
  compose stop "$SERVICE" >>"$LOG" 2>&1
  stamp=$(date -u +%Y%m%d%H%M%S)
  # shellcheck disable=SC2016 # expanded in the postgres container, where the dump comes in on stdin
  aside=$(in_db 'set -e; u=$POSTGRES_USER; db=$POSTGRES_DB; aside=${db}_rolled_back_'"$stamp"'
    dropdb -U "$u" --if-exists "${db}_restoring"; createdb -U "$u" "${db}_restoring"
    pg_restore -U "$u" -d "${db}_restoring" --exit-on-error
    psql -U "$u" -d postgres -v ON_ERROR_STOP=1 -q -o /dev/null \
      -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = '\''$db'\'' and pid <> pg_backend_pid()" \
      -c "alter database \"$db\" rename to \"$aside\"; alter database \"${db}_restoring\" rename to \"$db\""
    printf %s "$aside"' <"$DUMP" 2>>"$LOG") || return 1
  say "restored the database from $DUMP; the one ${TO:-the new version} migrated stays as $aside (dropdb it once nothing in it is missed)"
}

health() { docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null; }

update() {
  C=${APP_CID:-$(container)}
  [ -n "$C" ] || { say "no $SERVICE container: run docker compose up -d first"; return 1; }
  IMAGE=$(docker inspect --format '{{.Config.Image}}' "$C")
  OLD_ID=$(docker inspect --format '{{.Image}}' "$C")
  FROM=$(commit_of "$OLD_ID")
  say "update asked: $IMAGE (now ${FROM:-unknown})"

  if ! compose pull -q "$SERVICE" >>"$LOG" 2>&1; then
    say "pull failed: nothing changed"; status failed "$FROM"; return 1
  fi
  NEW_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE")
  TO=$(commit_of "$NEW_ID")
  if [ "$NEW_ID" = "$OLD_ID" ]; then
    say "already the newest image"; status done "$FROM" "$TO"; return 0
  fi
  status updating "$FROM" "$TO"

  if ! backup; then
    say "backup failed: not updating"; status failed "$FROM" "$TO"; return 1
  fi
  BEFORE=$(applied)
  docker tag "$OLD_ID" dougbot-previous:latest

  # A stopping point: a server that knows it (its /api/health has `restart`) finishes each run's current step.
  if in_app "bun -e \"fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(t=>console.log(t))\"" 2>/dev/null | grep -q '"restart"'; then
    compose kill -s USR2 "$SERVICE" >/dev/null 2>&1
    waited=0
    while [ "$waited" -lt "$STOP_WAIT" ]; do
      in_app "bun -e \"fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(t=>console.log(t))\"" 2>/dev/null |
        grep -q '"restart":"ready"' && break
      sleep 3; waited=$((waited + 3))
    done
    say "stopping point after ${waited}s"
  fi

  compose up -d "$SERVICE" >>"$LOG" 2>&1
  APP_CID=
  waited=0
  while [ "$waited" -lt "$HEALTH_WAIT" ]; do
    C=$(container)
    [ "$(health "$C")" = "healthy" ] && break
    sleep 5; waited=$((waited + 5))
  done
  if [ "$(health "$(container)")" = "healthy" ]; then
    say "updated: ${FROM:-unknown} -> ${TO:-unknown}"
    F=$(folder) && status done "$FROM" "$TO"
    docker image prune -f >/dev/null 2>&1
    return 0
  fi

  # Back to the image that worked: the tag points at it again, so `up` takes it without pulling.
  say "the new image didn't come up healthy in ${HEALTH_WAIT}s: back to ${FROM:-the previous one}"
  # The server migrates as it boots: unless it added none, the old image would refuse this database.
  if [ -n "$DUMP" ] && { [ -z "$BEFORE" ] || [ "$BEFORE" != "$(applied)" ]; }; then
    if [ "$RESTORE" = off ] || ! restore; then
      # The new version fits the database: unhealthy serves more than stopped.
      compose start "$SERVICE" >>"$LOG" 2>&1
      APP_CID=
      say "the database was migrated and $DUMP wasn't restored: staying on ${TO:-the new version}, which the old one can't follow. By hand: docker compose stop $SERVICE, restore $DUMP (SELF_HOSTING.md, Backups and restore), docker tag dougbot-previous:latest $IMAGE, docker compose up -d $SERVICE"
      sleep 20
      F=$(folder) && status failed "$FROM" "$TO"
      return 1
    fi
  fi
  docker tag dougbot-previous:latest "$IMAGE"
  compose up -d "$SERVICE" >>"$LOG" 2>&1
  APP_CID=
  sleep 20
  F=$(folder) && status failed "$FROM" "$TO"
  return 1
}

run() {
  discover_app || SERVICE=$(app_service)
  at=$(now_iso)
  # One exec: read FILES_DIR, write the heartbeat atomically, and consume any pending update request.
  out=$(in_app '[ -n "$FILES_DIR" ] || exit 1; f="$FILES_DIR/.doug-update"; mkdir -p "$f" && printf "{\"at\":\"%s\"}" "'"$at"'" > "$f/agent.tmp" && mv "$f/agent.tmp" "$f/agent" || exit 1; printf "%s\n" "$f"; if [ -f "$f/request" ]; then cat "$f/request" 2>/dev/null; rm -f "$f/request"; fi' 2>/dev/null) || exit 0
  F=${out%%"$NL"*}
  [ -n "$F" ] || exit 0
  case $out in
    *"$NL"*) request=${out#*"$NL"} ;;
    *) request= ;;
  esac
  if [ -n "$request" ]; then
    [ -n "$SERVICE" ] || SERVICE=$(app_service)
    update
  fi
  return 0
}

install_units() {
  [ "$(id -u)" = 0 ] || { echo "Run it with sudo: it installs a systemd timer." >&2; exit 1; }
  [ -f "$DIR/docker-compose.yml" ] || { echo "No docker-compose.yml in $DIR: run it from DougBot's folder." >&2; exit 1; }
  cp "$0" "$DIR/doug-update.sh" 2>/dev/null || true
  cat >/etc/systemd/system/$UNIT.service <<EOF
[Unit]
Description=DougBot updater (the app's update button)
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
Environment=DOUG_DIR=$DIR
ExecStart=/bin/sh $DIR/doug-update.sh run
EOF
  cat >/etc/systemd/system/$UNIT.timer <<EOF
[Unit]
Description=DougBot updater, every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload && systemctl enable --now $UNIT.timer
  echo "Updater on: the app's owner sees the update button within a minute (log: $LOG)."
}

# One run at a time: the timer's next pass waits for an update in progress.
lock() { exec 9>"$DIR/.doug-update.lock" && flock -n 9 || exit 0; }

case "${1:-run}" in
  run) lock; run ;;
  now)
    lock
    discover_app || SERVICE=$(app_service)
    F=$(folder) || { echo "The server isn't running." >&2; exit 1; }
    update ;;
  install) install_units ;;
  uninstall)
    systemctl disable --now $UNIT.timer 2>/dev/null
    rm -f /etc/systemd/system/$UNIT.service /etc/systemd/system/$UNIT.timer
    systemctl daemon-reload
    echo "Updater off." ;;
  *) echo "usage: $0 [run|now|install|uninstall]" >&2; exit 2 ;;
esac

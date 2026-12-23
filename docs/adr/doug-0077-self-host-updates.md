# doug-0077: Self-hosted servers update on their own

Status: accepted, 2026-11-27. This instance's own.

## Context

A self-hosted server stayed on the image of the day it was installed: updating meant downloading the compose file
again and running `docker compose pull && docker compose up -d`, which most people never did. The desktop app updates
itself from dougbot.app (`tauri.conf.json`'s updater), so a person saw the newest version in "About" while the window,
which loads the server's own pages (ADR 0036), showed an interface months old.

dougbot.app can't push an update to those servers: it doesn't know them, most sit behind a router or on a tailnet, and
a central server able to make every installation run new code would be the most dangerous thing it could hold. Each
server has to ask.

## Decision

**An `updater` service in `docker-compose.yml`, on by default.** Every server that downloads the compose file again
once, and every new installation, gets it. It runs `deploy/updater/update.sh` in the pinned `docker:cli` image (Docker's
CLI and Compose, nothing of ours to build), driving Docker through its socket. The script travels inside the compose
file as the `updater-script` config, because people download that file alone; `bun run sync:updater` copies it there
and `deploy/updater.test.ts` fails while the two differ.

**What it does, every `AUTO_UPDATE_EVERY` minutes (5):**

1. Pulls the app's image. The same image id as the running app: nothing more.
2. Downloads the compose file again from `AUTO_UPDATE_COMPOSE_URL` (dougbot.app's, the file of the build it runs) and
   keeps it only when Compose reads it with this `.env`; unreachable, the image is updated with the file there.
3. Migrates from a throwaway container while the running version still serves, as `deploy/deploy.sh` does.
4. Announces the restart (SIGUSR2, docs/adr/doug-0005): agents stop at their next step, and it waits for `/api/health`
   to say `restart: ready`, at most the 30 minutes the server holds.
   The signal is sent from inside the container (`docker exec … sh -c 'kill -USR2 1'`, which Docker's init passes on):
   `docker kill --signal` would have dockerd treat the container as stopped by hand, and an update cut short would then
   leave DougBot down after the next reboot.
5. `docker compose up --remove-orphans --wait` of every service but itself (a service the new file renamed, as
   `agentes` became `dougbot`, leaves no old container holding its port); a new compose file then has a container of the same image
   recreate the updater a moment later, since it can't recreate itself.
6. Not healthy within 150 s: back to the compose file and the image before (by id), and that image is written to
   `/state/skip` and never tried again; the next new one is.

**Running Compose as the person does, on every machine.** The project, its files and directory come from the
container's own Compose labels; the directory is mounted at `/project` and reached by its host path through a symlink,
so the paths Compose hands Docker are the host's. That holds on Linux, on a Mac (Docker Desktop, OrbStack, Colima: the
socket at `/var/run/docker.sock` is the Docker VM's, and the folder sits under the shared home) and on Windows from
WSL 2. Docker Desktop on Windows run from PowerShell labels Windows paths (`C:\Users\…`) only the Windows CLI
translates: there the updater works from `/project` itself, which holds because no other service mounts a path of the
directory, and it leaves its own recreation to the next `docker compose up -d` by hand.

**What holds it.** `AUTO_UPDATE=off` in `.env`. `DOUGBOT_IMAGE` set to a version tag, a digest or an image of the
machine (`agentes:current`, dougbot.app's own deploy) holds that version: only `:latest` and `:edge` of a registry
image follow. dougbot.app's `deploy/deploy.sh` leaves the service out: there the deploy is the update.

**The apps, and the server inside the desktop app.** The desktop app (Mac and Windows) carries its own server for
"Run DougBot on this computer" (ADR 0066), which moves with the app's updates. Preferences › Updates › "Install updates
by itself, at night" installed them between 03:00 and 05:00, once no agent works there, but was on by default only
with that server; it is now on for everyone (`autoUpdateOn`), a person's choice still winning, so an app that shows a
server elsewhere keeps up too. The phone apps come from the stores; the web app is the server's. With the server
current, every app a person opens is.

## Consequences

- The socket makes the updater as strong as root on the host. It publishes no port, has no capability, and reaches the
  registry, the compose file's address and the app; the compose file it downloads is trusted as much as the image
  already is, both coming from dougbot.app.
- An update reaches a server minutes after the image is published, which dougbot.app does once the build runs healthy
  there (doug-0044).
- A rolled-back server runs the previous image by its id until a newer one comes; a `docker compose up -d` by hand in
  between starts the image that failed.
- A server older than this file needs one update by hand, the last.

## Addendum 2026-12-10: the compose file in a directory that isn't root's

The updater runs as root with every capability dropped, and wrote the new compose file as `<file>.new` beside the old
one. In an install made without root (Linux with the person in the docker group, WSL), root without `DAC_OVERRIDE`
can't write there: the compose file stayed old for good, so nothing a new one added ever started (WhatsApp, on in every
install since doug-0001's addendum of the same day), and the log blamed the download. The updater now downloads into
its own volume and writes over the old file in place, so the file keeps its owner and mode, and gets `DAC_OVERRIDE`
alone back (it holds Docker's socket, which is more). A file it still can't write is said with what to do, and the app
updates anyway. A server whose updater predates this fixes itself only by hand, once: download the compose file again
and `docker compose up -d`.

## Addendum 2026-12-18: the database before a migration, and the hours of an update

**A version back needs its database back.** A version refuses to start on a database a newer one migrated
(`migration-guard.ts`), so putting only the image back left the app restarting over and over. Both updaters (this
service and `deploy/update/doug-update.sh`, doug-0063) now dump the database before anything changes, and a dump that
fails stops the update. When a version that applied migrations isn't healthy, the app stops, the dump is restored into
a database of its own, the two trade names in one transaction and the version before starts. The migrated database
stays as `<db>_rolled_back_<time>`: what people wrote between the dump and the rollback is in it, and only a person
decides it isn't missed. When the restore fails, or with `AUTO_UPDATE_RESTORE=off`, the app stays on the new version,
the one its database fits, and the log says how to go back by hand. A database outside the compose file is updated
without a dump, which the log says. Dumps kept: `AUTO_UPDATE_KEEP_DUMPS`, 3 here and 7 in `doug-update.sh`, whose dumps
are in the person's own folder.

**`AUTO_UPDATE_WINDOW`** (`HH:MM-HH:MM`, UTC because the updater's image has no time zones; it may cross midnight) keeps
pulls and swaps to those hours. Empty is any hour, as before. One that doesn't read is ignored and said in the log: a
typo must not leave a server without security updates. `doug-update.sh` has none, since a person asks for each of its
updates.

## Addendum 2026-12-23: the desktop app doesn't wait for the night

Installing only between 03:00 and 05:00 left behind every computer that is off at night: a person asked why a model out
for two days wasn't in their app. The app now looks for a version every 15 minutes (it was 6 hours) and installs it,
at any hour, once nobody has touched the computer for 10 minutes and no agent works on it. A window of the app that
plays sound counts as someone there, so a call or a video isn't cut. The night stays, for systems that can't say how
long they have been idle. An install that fails is tried again after 6 hours, or at once with a newer version, since
each try downloads the whole build. A server running inside the app goes away for about a minute for whoever reaches it
from elsewhere, now in the day too, as the Docker one already does.

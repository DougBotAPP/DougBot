# doug-0044: DougBot's official repository, by invitation, and the forks under it

Status: accepted. This instance's own. 2026-11-20. Builds on ADR 0002 (no private in-process module), ADR 0152 (the
push relay), ADR 0180 (contributions and their license) and SYNC-DOUG.md (how this fork follows agentes.chat).

## Context

DougBot lived in one private repository that was at once the product and one company's own setup: production
(dougbot.app) followed its `main`, and nobody else could install it, run it or send a fix. The goal is to let invited
people self-host DougBot with one command, use the same phone app, and send pull requests that reach everyone, while
the company that started it keeps changing its own copy freely.

What stood in the way, in the code:

- `curl -fsSL https://dougbot.app/install | sh` installed agentes.chat, not DougBot: the installer ran
  `@agenteschat/setup` from npm, whose image is `ghcr.io/agentes-chat/agentes:latest`, and the compose file defaulted to
  the same image.
- `SOURCE_URL` (AGPL-3.0 section 13) pointed at agentes.chat's repository, which has none of DougBot's changes.
- Phone pushes from a self-hosted server went to agentes.chat's relay, which signs for agentes.chat's apps, not
  DougBot's.
- Pull requests were asked to accept Codari's CLA (ADR 0180), which licenses contributions to Codari, not to DougBot.

## Decision

**Three levels, each following the one above it every day.**

```
agentes.chat (public)                   upstream of everything
  └─ DougBotAPP/dougbot (private)      DougBot's official repository: pull requests from everyone land here
       ├─ dougbot.app                   the shared server, running its main
       ├─ every self-hosted DougBot     installed from dougbot.app/install, updated from its image
       └─ a private fork (the Zim's)    a company's own changes; follows the official main
```

- The official repository belongs to a GitHub organization, so an invited person gets read access, forks, and sends a
  pull request; only maintainers merge. A fix good for everyone goes there; a change for one company only goes to that
  company's fork.
- `.github/workflows/acompanhar-oficial.yml` is the same file at every level: in the official repository it follows
  agentes.chat, in any other it follows the official one, reading it with the fork's `DOUGBOT_OFICIAL_TOKEN` secret
  (contents: read). It merges, runs the quality gate and moves `main` only when the gate passes, as before.

**One install command, DougBot's own.**

- The image is `ghcr.io/dougbotapp/dougbot`. It is published by dougbot.app's own daily update once the new build
  runs healthy there, so what people install is what the shared server already runs. It is private while the
  repository is: the installer signs Docker in to `ghcr.io` with the invited person's GitHub user and a token that reads
  packages (`--github user:token`, `DOUGBOT_GITHUB`, or asked on the terminal, never printed), once.
- The setup is the image's own: the Dockerfile builds `packages/setup` into the web app's folder and the server serves it
  at `/install/setup.js`; `install.sh` downloads it from the server it came from instead of npm. Its constants
  (`INSTALL_URL`, `IMAGE`, `GUIDE_URL`, `ISSUES_URL`) are DougBot's, the compose file's default image too, and its words
  say DougBot (`brandText` in `packages/setup/src/lib.ts`, the same rule as `@dougbot/i18n`'s, copied because the MIT
  package bundles none of the AGPL workspace).
- `SOURCE_URL` defaults to the official repository.

**The phone app is the same for everyone.** The TestFlight build points at dougbot.app; a self-hosted person picks
"Seu servidor" and types their address. Pushes from a self-hosted server go through DougBot's relay on dougbot.app
(`PUSH_RELAY_URL` default), which needs dougbot.app to run with `PUSH_RELAY_SERVE=on` and the app's APNs and Firebase
keys.

**Contributions are signed off, not licensed to Codari.** Codari's CLA bot runs only in agentes.chat's own repository;
DougBot asks every commit of a pull request from a fork for a `Signed-off-by` line (the Developer Certificate of
Origin, `.github/workflows/dco.yml`). Contributions come in under AGPL-3.0, as the rest of the code. Taking contributions
under other terms, a commercial license included, would take a contributor agreement of DougBot's own: a new decision.

## Consequences

- Invited is not secret: whoever receives the code receives it under the AGPL and may pass it on. And dougbot.app,
  being open to people who were not invited, owes its users the source (section 13): the repository stays private only
  while every person on dougbot.app can get access to it on request, and opens when that stops being true.
- The image is built for amd64 only (dougbot.app's machine). An arm64 server can't run it until a build for it exists.
- Pull requests from forks run the CI only after a maintainer approves them, and never on the machine that runs
  production.
- A company fork changes what it wants, but each change it keeps that the official one doesn't have is a conflict the
  daily merge may meet; what is good for everyone moves up.

## Addendum 2026-11-20: nothing of the upstream brand reaches a person

The official repository's owner decided that a person (someone using DougBot, installing it, or reading its
repository) sees only DougBot: its name, its domain (`dougbot.app`), its icons, its screens and its folder and program
names. The project it is based on is named in exactly these places, which the license asks for: the README's About
line, `NOTICE`, `LICENSE`, the desktop app's About box ("Based on agentes.chat by Codari Global, LLC") and the about
pages' "based on" link (`DOCS_SITE` in `packages/i18n/src/docs.ts`, used for nothing else). Upstream's own legal texts
(`TRADEMARKS.md`, `COMMERCIAL.md`, `CLA.md`) stay in the tree as they came, linked from nothing of ours.

- **Words** a person reads go through the brand layer (`brandText`/`brandTree`): the shared strings already did; the
  desktop and phone apps' own strings now do too (`apps/desktop/src/i18n/index.ts`, `apps/mobile/src/i18n/merge.ts`),
  so every language reads "DougBot" without editing the translation files. Strings built in code say "DougBot".
- **Addresses** are ours: help, docs and download on `dougbot.app` (`BRAND_SITE`, `docsUrl`), the installer
  `https://dougbot.app/install`, the image `ghcr.io/dougbotapp/dougbot`, the repository `DougBotAPP/dougbot`, the
  desktop releases' default repository, the feedback inbox, the usage report's address and the outbound
  `User-Agent`/`Referer`. The usage report has no collector on dougbot.app yet: until one exists, reports sent there
  are dropped (the sender logs at debug level only). Relayed feedback is off by default (`FEEDBACK_RELAY`): dougbot.app
  takes it (`POST /api/feedback/inbox`) only once its `FEEDBACK_EMAIL` is set.
- **Pictures** are the Doug's: the terminal logo of both installers (`packages/setup/src/term.ts`, `term-sh.ts`, its
  head from the drawer's `CABECA`, `packages/ui/test/logo-mark.test.ts` holds them equal), the macOS .dmg background,
  the Windows installer (already), the release notes' first-open picture.
- **Release files** are named `DougBot_<version>_…`; the server still finds releases published as `agentes_<version>_…`
  (`findAsset` in `apps/server/src/routes/desktop.ts`).
- **Not renamed**, because no person sees them and renaming them would make every daily merge with upstream conflict:
  code identifiers, header names (`X-Agentes-*`), `AGENTES_*` variables, storage keys, the database's name and user,
  crate and module names, comments, the `agenteschat://` link scheme (the server trusts it for sign-in, OAuth returns
  and QR codes; the apps register `dougbot://` first) and `/api/instance`'s `name` (the apps check it).
- **Folders and the command on people's computers** (second step): a new install goes in `/opt/dougbot` (root) or
  `~/dougbot`, and an install made before keeps its `/opt/agentes` or `~/agentes` (`install.sh`). Agents' own folders
  go under `~/dougbot` on a computer connected now, under `~/agentes` where it already exists (`defaultWorkBase` in
  `apps/server/runner/config.ts`), so no agent loses its folder. The runner's installer also puts `dougbot-runner`
  beside `agentes-runner` (a link; `dougbot-runner.cmd` on Windows) and names that one. The apps still show
  `agentes-runner` in the commands they print, since a computer installed before has only that name until it is
  installed again. Not renamed: the runner's home (`~/.agentes-runner`, `/var/lib/agentes-runner`), its services
  (`agentes-runner.service`, `chat.agentes.runner`), the compose service `agentes` and the Tailscale name `agentes`
  (the compose file's default; changing it would move every existing server to a new address).

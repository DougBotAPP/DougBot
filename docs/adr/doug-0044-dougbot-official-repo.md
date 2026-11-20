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
  └─ dougbot-app/dougbot (private)      DougBot's official repository: pull requests from everyone land here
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

- The image is `ghcr.io/dougbot-app/dougbot`. It is published by dougbot.app's own daily update once the new build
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

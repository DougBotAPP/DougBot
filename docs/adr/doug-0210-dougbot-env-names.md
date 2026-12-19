# doug-0210: DougBot's environment variables are `DOUGBOT_*`

Status: accepted, 2026-12-18. This instance's own. Continues [doug-0206](doug-0206-own-folders.md) (DougBot's own
folders): the same separation from agentes.chat, for the names of environment variables.

## Context

DougBot comes from agentes.chat, and its variables kept that project's prefix: `AGENTES_SECRET` (the master secret),
`AGENTES_RUNNER_HOME`, `AGENTES_RUNNER_SERVICE`, `AGENTES_MCP_*` (what the runner hands its MCP process),
`AGENTES_FRAME` (an installer's frame), `AGENTES_SERVER_SERVICE`, `AGENTES_SHARED_BIN`, `AGENTES_CO_AUTHORS` and the
rest. With both apps on one computer, a variable one sets in a shell or a service is read by the other. The owner asked
for nothing named after agentes.chat to remain in DougBot.

Those names are also written down in places DougBot doesn't rewrite: a `.env` made by an older setup or desktop app,
a runner's systemd unit or launchd plist, the native server's service file, a Coolify resource, an operator's own
environment and scripts, and the process of a runner that hasn't updated itself yet (doug-0164).

## Decision

1. **DougBot's name for each variable is `DOUGBOT_*`**, the config key too: `Config.DOUGBOT_SECRET` is what the code
   reads, and `AGENTES_SECRET` is no longer a setting of its own in `packages/config/src/schema.ts` nor in
   `.env.example`.
2. **Whatever DougBot writes uses its own name**: the native server's and the desktop app's `.env`, the setup's,
   `install.sh` and the runner's installer, the compose files of `deploy/`, a runner's and the native server's service
   files, and the environment of every process the runner starts.
3. **Whatever comes from outside the process is read under both names, DougBot's winning when both are set.** One
   helper per package does it, never a scattered `??`:
   - `packages/config`: `LEGACY_ENV_NAMES` (today only `DOUGBOT_SECRET` → `AGENTES_SECRET`) and `envValue`, used by
     `loadConfig`.
   - `packages/adapters/src/env-names.ts` (`dougbotEnv`, `deleteDougbotEnv`): the runner (its home, its service, the
     MCP process's variables, the box), the native server's service and the runner's own children. A child that must
     not inherit a variable loses it under both names.
   - `packages/setup/src/env.ts` (`dougbotEnv`): `DOUGBOT_SETUP_*`, `DOUGBOT_FRAME`, `DOUGBOT_RUNNER_HOME`.
   - Shell and compose files spell it out: `${DOUGBOT_X:-${AGENTES_X:-default}}`.
   - The desktop app's server folder: a `.env` with `AGENTES_SECRET` keeps it and gets no `DOUGBOT_SECRET` beside it.
4. **A handoff inside one bundle is simply renamed**: the runner to its MCP process, its hooks and terminals, its box,
   its host's children. A CLI's config that names those variables is written again by the same runner on every turn,
   and a runner restarts its CLIs when it updates; the MCP process still reads the old names too, through the same
   helper, so nothing depends on that.
5. **Guards cover both names.** The command policy treats reading `$AGENTES_MCP_TOKEN`, `$AGENTES_RUNNER_HOME` and
   `$AGENTES_MCP_SOCKET` as it treats DougBot's names: a runner not yet updated still sets them.
6. **Not renamed**: names that are agentes.chat's own (`AGENTES_APP_ID`, the import card for that app), Coolify's
   variables derived from its service's name (`SERVICE_URL_AGENTES_3000`) and its generated secret
   (`SERVICE_HEX_64_AGENTESSECRET`, whose value is now handed to the app as `DOUGBOT_SECRET`; renamed, Coolify would
   generate a new secret), and the SWAS test stub named after its `agentes` service. The service and program names
   (`agentes-runner`, `agentes` in compose files) are another change's.

## Consequences

- **The old names stay readable indefinitely.** The master secret encrypts every key stored in the database (model
  providers, connectors, mailboxes, the wallet's identity): an install whose `.env` says `AGENTES_SECRET` must keep
  opening them, and DougBot never rewrites a person's `.env` to rename it. The same holds for service files written by
  older runners and servers, which stay on people's computers.
- Setting both names to different values is a mistake the server no longer refuses: `DOUGBOT_SECRET` is the one read.
  SELF_HOSTING.md says not to add it beside an existing `AGENTES_SECRET` with another value.
- An agent's own script that used `$AGENTES_SHARED_BIN` gets nothing from an updated runner: the prompt has always
  given the folder's path too.

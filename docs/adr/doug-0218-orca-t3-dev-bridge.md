# doug-0218: ORCA and T3 Code bridge in the DEV area

Status: accepted, 2026-12-21. This instance's own. Extends the DEV area ([doug-0217](doug-0217-dev-area.md)) and headless T3 Code orchestration ([doug-0137](doug-0137-junin-t3-code-orchestrator.md)).
Code: `packages/adapters/src/machine-protocol.ts`, `apps/server/runner/orca.ts`, `apps/server/runner/dev-bridge.ts`, `apps/server/runner/t3-code.ts`, `packages/engine/src/dev/bridge.ts`, `apps/server/src/routes/app/dev.ts`, `packages/client/src/dev/*`, `apps/web/src/components/dev/DevComputerTools.tsx`, `apps/web/src/components/dev/DevBridgePanel.tsx`.

## Context

DougBot's DEV area (`doug-0217`) gives a workspace one place to review a mission's conversation, code diff, terminal and pull request, while `doug-0137` already runs a headless T3 Code MCP runtime per coding agent on connected computers. At the same time, developers run **Orca** (`stablyai/orca`) locally to organize git worktrees, agents and orchestration workers. Previously, DEV had no visibility into Orca or T3 Code: people had to leave DougBot to see whether Orca or T3 Code was running on the agent's computer, could not launch or steer T3 Code threads via MCP on a mission's worktree from DEV, and could not hand off work between Orca and T3 Code on the same folder.

## Decision

1. **The DougBot mission stays the single authority.** The mission still owns `.worktrees/m-<id>`, its diff, its GitHub PR and its permissions (`doug-0217`). Orca and T3 Code attach to that same worktree folder; nothing creates duplicate checkouts or a second session list in the database. No new tables or migrations are added: opaque link and execution events are recorded in `mission_events` using a closed constant (`DEV_BRIDGE_EVENT_KINDS`), and live runtime state is read on demand from the computer.

2. **Runner protocol 89 (`DEV_BRIDGE_PROTOCOL = 89`, `MACHINE_PROTOCOL_VERSION = 89`) with one closed op `dev.bridge`.**
   - Routed under `OP_ROUTES["dev.bridge"] = "agent"`. In system mode, `Supervisor.run` strips forged `t3Grants` and forwards authorized `t3Grants` for `dev.bridge` actions that touch T3 Code, just as it does for `t3.call`.
   - Closed discriminated union of actions: `status`, `inspect`, `connect_orca`, `activate_orca`, `start_t3`, `start_orca`, `read`, `send`, `stop`.
   - **Passive reads have zero side effects.** `T3CodeManager.peek()` inspects whether T3 Code is installed and whether a managed server is already running without installing, starting or restarting `t3 serve`. `status` and `inspect` never launch `orca serve` or `t3 serve`.
   - **Strict path containment on the runner.** Every mission action validates its folder through `resolveMissionFolder` (realpath inside the agent's workspace, symlink escape refused, verified git worktree). Every `read`, `send` and `stop` re-runs a fresh `inspect` on that folder and refuses any session ID not returned for that canonical worktree.

3. **T3 Code via MCP (`apps/server/runner/t3-code.ts`, `dev-bridge.ts`).**
   - Reuses the existing loopback `T3CodeManager` and its PKCE OAuth Streamable HTTP MCP client (`doug-0137`) with the existing allowlisted tools (`t3_project_list`, `t3_project_create`, `t3_thread_list`, `t3_thread_launch`, `t3_thread_read`, `t3_thread_send`, `t3_thread_interrupt`).
   - `start_t3` ensures a T3 project for the mission's repository (`createWorkspaceRootIfMissing: false`) and launches a thread with `workspaceStrategy: { type: "existing_worktree", worktreePath }`, explicit `providerInstanceId` from `authorizedT3Accounts` (respecting `ADR 0059 §3` and `missions.ai`), and a stable `clientRequestId`.
   - `stop` calls `t3_thread_interrupt` on that single thread and never calls `t3.stop`.
   - Never returns `binaryPath`, `baseDir`, `endpoint`, tokens or raw provider configs to the browser.

4. **Orca via allowlisted CLI adapter (`apps/server/runner/orca.ts`).**
   - Attaches to the user's running Orca runtime (`orca status --json`). On Linux, prefers `orca-ide` over `orca` to avoid GNOME's `/usr/bin/orca` screen reader, and always validates the `{ ok, result }` JSON envelope.
   - Invokes `spawn` with an argv array and no shell, stripped environment (`withoutSignIns` plus `ORCA_ENVIRONMENT` / `ORCA_PAIRING_CODE` removed), 30 s timeout, bounded output and secret/path redaction.
   - Closed command allowlist: `status`, `repo list`, `repo add --path`, `worktree show`, `worktree list`, `worktree activate`, `agent list|show|read|launch|send`, `orchestration run-list|worker-list|worker-read|worker-stop`. Never calls destructive commands (`worktree rm`), approval overrides (`approve`/`deny`), `computer`, `browser`, `mcp exec|connect`, or `serve`.
   - Allowed Orca launch agents are restricted to `claude`, `codex` and `opencode`; prompts are built server-side and passed as argv data, never as shell strings or flags.
   - Never leaks `<repoId>::<path>` handles or absolute host paths to the browser or `mission_events`.
   - Only exposes `canStop: true` for Orca sessions with a verified stop operation (orchestration worker dispatches); standalone Orca chat/terminal agents report `canStop: false`.
   - Reports explicit degradation states (`ready`, `not_installed`, `not_running`, `unreachable_boxed`, `system_mode`, `error`), plus engine states (`no_computer`, `offline`, `outdated`, `not_started`, `removed`).

5. **Single-writer guard and authorization.**
   - Read (`getDevBridge`, `readDevBridgeSession`): `devMission`.
   - T3 write (`start_t3`, `send`, `stop`, `post_to_mission`): `devActor` + `requireOpen`, with T3 accounts revalidated against `authorizedT3Accounts` on every call.
   - Orca write (`connect_orca`, `activate_orca`, `start_orca`, Orca `send` and `stop`): `devActor` + `drivesComputer` (the computer's pairer, because Orca runs under that user's local sign-ins).
   - **Per-mission advisory lock + fresh inspect:** before `edit`, `discard`, `commit`, `start_t3` and `start_orca`, the engine takes a transaction-scoped advisory lock (`pg_advisory_xact_lock` on `dev-write:<missionId>`) and checks a fresh, uncached `inspect` alongside `writeItemLive` and `mainTurnRunning`. Only actively working or waiting-for-approval external sessions count as busy (idle/done threads never block writes). A `409 dev.busy` response names the active session so the UI can offer "Interromper". `send` is refused while a lead turn or write item is active, and fails closed if the target session's status cannot be verified; authorized `stop` is always permitted.
   - External transcripts and session summaries reach models only through `untrustedBlock`.

6. **DEV tab UI (`/org/<org>/dev`).**
   - `DevHome`: adds an **Orca e T3 Code** status section (`DevComputerTools`) below `DevLinks` for the selected lead's computer, showing passive availability without side effects.
   - `DevPage`: adds an **Orca & T3** tab (`DevBridgePanel`) next to `Alterações` and `Terminal` (with an active-session count badge), showing Orca worktree/agents/workers, T3 Code MCP threads, one-click Orca → T3 handoff ("Enviar ao T3"), live transcript read, steering, thread interrupt and explicit "Trazer para a conversa".

## Phase 2 (deferred)

- Exposing dedicated `dev_t3_launch`, `dev_t3_read` and `dev_t3_send` tools on DougBot's external `/mcp` OAuth server so agents running inside Orca can invoke T3 Code through DougBot directly. Deferred from v1 to avoid expanding OAuth consent flows and scopes in the initial release; consent UX and per-mission scope narrowing will be specified separately.

## Consequences

- Older runners (`protocol < 89`) continue serving DEV git (`88`) and agent `t3_*` tools (`78`) without `unknown op` errors; the UI shows a clean update prompt.
- Desktop and mobile binaries require no rebuilds; all changes ship through server, runner bundle, engine, client and web.

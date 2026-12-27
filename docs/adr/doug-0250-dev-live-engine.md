# doug-0250: live internal engine and user-chosen modes in the DEV area

Status: proposed (tracked in [#1126](https://github.com/DougBotAPP/DougBot/issues/1126)), 2026-12-26.
Extends the DEV area ([doug-0217](doug-0217-dev-area.md)), the Orca/T3 bridge
([doug-0218](doug-0218-orca-t3-dev-bridge.md)), local folders
([doug-0220](doug-0220-local-folder-and-cli.md)), and headless T3 Code orchestration
([doug-0137](doug-0137-junin-t3-code-orchestrator.md)).

> Note: numbered `doug-0250` because `doug-0249-proactive-follow-ups.md` is already assigned on `main`.

Code (PR 1): `packages/adapters/src/machine-protocol.ts`, `apps/server/runner/t3-code.ts`,
`apps/server/runner/dev-bridge.ts`, `packages/engine/src/dev/bridge.ts`,
`apps/server/src/routes/app/dev.ts`, `packages/client/src/dev/*`,
`apps/web/src/components/dev/DevBridgePanel.tsx`, `apps/web/src/components/dev/dev-bridge.css`,
`packages/i18n/src/dev-area.ts`.

## Context

DougBot's DEV area (`doug-0217`) unifies a mission's conversation, diff, terminal, and pull
request, while `doug-0137` already runs a headless loopback `t3 serve` runtime per coding
agent with mirrored `machine_accounts` (`dougbot-*`). However, `dev.bridge` (`doug-0218`,
protocol 89) lacked direct T3 Desktop handoff, explicit `steer`/`queue` delivery selection,
inline answers for pending `user_input` questions, and sub-thread metadata.

Pull request #844 (`Let's Get Cooking`) also surfaced demand for a per-project mission
queue, welcomed as a small standalone PR on top of DEV.

## Decision

1. **The DougBot mission remains the single authority.** The mission still owns
   `.worktrees/m-<id>`, `AgentScope.readOnlyFolders`, GitHub scopes, pull requests,
   merge approvals, and `audit_log`. No third-party frontend fork is embedded, and
   `pull_request_merge` stays strictly inside DougBot.

2. **Three user-selectable modes ("where and how to work").**
   - **Mode 1 — Internal DougBot (default, zero setup):** uses the runner-managed headless
     `t3 serve` in `<agentWorkspace>/.t3-code/` with mirrored `machine_accounts`
     (`dougbot-*`).
   - **Mode 2 — Connected to the user's T3 Desktop or server (owner opt-in, planned):**
     pairs DougBot with an existing `~/.t3` runtime or remote host via `t3 pair` /
     `PeerLink`, strictly filtered by `getWorktreeThreadIds`.
   - **Mode 3 — Hybrid 1-click handoff (shipped in PR 1):** adds the allowlisted
     `activate_t3` action in `apps/server/runner/dev-bridge.ts` (mirroring
     `activate_orca`), running `t3 app <worktreePath>` (`DesktopAppActivationRequest`)
     with `spawn` (no shell), stripped env (`withoutSignIns`), bounded timeout, and
     canonical `missionFolder` containment.

3. **Runner protocol 92 (`DEV_BRIDGE_V2_PROTOCOL = 92`).**
   - Preserves `DEV_BRIDGE_PROTOCOL = 89` for backward compatibility.
   - Expands `T3_CODE_ALLOWED_TOOLS` safely with `t3_queue`, `t3_thread_group`,
     `t3_thread_update`, `t3_thread_handoff`, `t3_worktree_status`,
     `t3_attachment_prepare_upload`, and `t3_thread_send_attachments`.
   - Strictly excludes destructive/host-wide tools: `pull_request_merge`,
     `t3_project_delete`, `request_secret`, `t3_environment_preferences_update`, and
     `t3_theme_set`.
   - Adds `activate_t3` and `answer_pending` to `DEV_BRIDGE_ACTIONS`, optional
     `mode?: "auto" | "steer" | "queue"` on `send`, and optional `pendingRequestId` /
     `parentThreadId` on `DevBridgeSession`.
   - Runners `< 92` keep full protocol 89 functionality and return a clean
     `dev.outdated` conflict error on v2-only actions.

4. **Theme & Simple Mode parity (`doug-0045`, `packages/client/src/lib/appearance.ts`).**
   Every new DEV surface uses DougBot theme tokens exclusively (zero hardcoded hex brand
   colors), working cleanly across Vidro dark/light, `simple-mode.css`, all 6 member
   palettes, and all 9 custom accents.

5. **License and branding boundary.**
   `pingdotgg/t3code` source code is MIT-licensed (compatible with DougBot's
   `AGPL-3.0-only`), while `TRADEMARK.md` protects the T3 Code name, logos, and icons.
   The DEV UI stays 100% DougBot-branded with plain factual text only in handoff controls.

## Consequences and rollout

- **PR 1 (this ADR):** protocol 92, `activate_t3` (`t3 app`), `steer`/`queue` send mode
  toggle, inline `t3_pending_request` answer card (`Espera você`), sub-thread indicator,
  and safe `T3_CODE_ALLOWED_TOOLS` expansion.
- **Follow-up PRs (planned in #1126):** live `/api/dev-session` stream tunnel,
  `Espera você`/`Settle` cockpit & checkpoints, owner opt-in `PeerLink`, and mobile
  parity + unified `Resultado`.

# doug-0086: Common instructions for all agents and departments

Status: accepted, 2026-11-29. This instance's own.

## Context

People in a workspace often want standing rules that apply to every agent: tone of voice, compliance boundaries,
response formatting, escalation rules or domain conventions. Until now, teams had to paste the same text into every
agent's individual `instructions` field (hard to maintain and easy to drift) or mix rules for agent behavior into
`organizations.context`, which is meant to describe the company/person rather than agent behavior.

Additionally, some channels assembled their prompts differently:

- Chat runs, routines and computer brains read `buildRunContext` (`Block 1` + per-agent `Block 2`).
- WhatsApp (`whatsappAgentPrompt`) had its own prompt builder and trimming loop (`fitWhatsAppPrompt`).
- Live Voice (`live-voice.ts` / `live-voice-prompt.ts`) built `whoYouAre` without team memory and passed raw
  `agent.instructions` instead of `agentInstructions(agent)`, omitting merged house templates and `HOUSE_SECRECY`.

## Decision

**Schema (idempotent DDL in `EXTRA_COLUMNS`).** Add three columns without creating numbered migrations:

1. `organization_settings.common_instructions text NOT NULL DEFAULT ''` — workspace-wide standing rules inherited by
   all agents (up to `20_000` characters, `COMMON_INSTRUCTIONS_MAX`). Cleared to `''` on `resetWorkspace` alongside
   `organization_settings` (`RESET_PARTIAL`).
2. `agent_groups.instructions text NOT NULL DEFAULT ''` — standing rules shared by every agent assigned to a group /
   setor (up to `10_000` characters, `GROUP_INSTRUCTIONS_MAX`). `agent_groups` is already cleared by `RESET_ERASES`.
3. `agents.skip_common_instructions boolean NOT NULL DEFAULT false` — per-agent opt-out flag allowing individual agents
   (for example, specialized external bots) to skip `common_instructions` while keeping group and own instructions.

**Prompt caching and channel parity.**

- **Engine (`packages/engine/src/common-instructions.ts`):** `caches.commonInstructions` (`TtlCache`) stores
  `${orgId}:org` (org common instructions) and `${orgId}:groups` (`Map<groupId, { name, instructions }>`). Updating
  common instructions invalidates `${orgId}:org`; group create/update/rename/delete invalidates `${orgId}:groups`;
  `invalidateOrg(orgId)` clears both via `Object.values(caches)`.
- **Chat, Routines & Computer Brains (`packages/engine/src/context.ts`):** `# Instructions for all agents` (when non-empty
  and `!agent.skipCommonInstructions`) and `# Instructions for <group.name>` (when `agent.groupId` belongs to a group
  with non-empty instructions) are injected into **Block 1** right after `# About the organization` / `# About the
  person` and **before** `cache: true`. All standard agents share one cached system prefix, and `sessionPrompt` /
  `turn.system` / `lean.ts` (`/^Instructions for /i` in `FIRST`) inherit it automatically.
- **WhatsApp (`packages/engine/src/whatsapp/agent.ts`):** `knowledgeFor` loads common instructions (respecting
  `skipCommonInstructions`) and group instructions, injects them right after `# About the business`, and
  `fitWhatsAppPrompt` never drops them before `memory`, `teamMemory` or `orgContext`.
- **Live Voice (`packages/engine/src/live-voice.ts`, `live-voice-prompt.ts`):** `whoYouAre` injects org common
  instructions (clipped at `4,000` chars), group instructions (`4,000` chars) and team memory (`2,000` chars).
  `voiceAgent` now resolves `agentInstructions(a)` and passes `house: Boolean(a.houseTemplate)` so house templates and
  `HOUSE_SECRECY` work identically to chat without leaking house text to API callers.

**API, Permissions & Audit.**

- `GET /organizations/{orgId}/common-instructions` returns `{ instructions, canEdit }` to workspace members (`read`).
- `PUT /organizations/{orgId}/common-instructions` requires `configure` or `manage_agents`, enforces
  `COMMON_INSTRUCTIONS_MAX`, invalidates `${orgId}:org`, and records audit event
  `organization.common_instructions_updated` with `{ chars, empty }` (never logging raw prompt text).
- `POST`/`PATCH .../agent-groups` accept `instructions` (up to `GROUP_INSTRUCTIONS_MAX`), returned in group views.
- `PATCH`/`POST .../agents` accept `skipCommonInstructions` (`EDITOR_FIELDS` + managers/owners; blocked on the right
  hand via `RIGHT_HAND_EDITABLE`), and `Agent` responses include `skipCommonInstructions`.

**UI (Web & Mobile) and Team Rules.**

- **Settings › General:** dedicated card *"Instruções comuns (todos os agentes)"* separated from *"Sobre a empresa"*,
  plus quick access button from **Equipe** and an in-place **"Herdado por todos os agentes — Editar"** collapsible
  section (plus group instructions and the *"Ignorar regras comuns neste agente"* toggle) on each agent's
  **Instruções** view on Web and Mobile.
- **Departments (Setores):** Web `GroupNameDialog` and Mobile `NewSectorScreen` / `SectorScreen` edit group
  `instructions`.
- **Team Memory quick rule:** `TeamMemoryCard` (Web) and `TeamMemoryList` (Mobile) expose an explicit
  **"+ Adicionar regra do time"** action wired to `POST /organizations/{orgId}/context-items` with
  `kind: "preference"`.

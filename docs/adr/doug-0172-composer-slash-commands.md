# doug-0172: Composer slash commands, `$skill` mentions, `/compact`, `/autocompact` and Claude fast mode

Status: accepted (2026-12-11). This instance's own; complements ADR 0032 (computer brains), ADR 0059 (AI plans and accounts), docs/adr/doug-0063-protected-house-material.md (protected house material) and docs/adr/doug-0162-default-agent-knowledge.md (built-in knowledge).

## Context

Power users migrating from coding harnesses (notably T3 Code) expect fast keyboard-first composer commands inside conversations: compacting session context on demand or toggling auto-compaction, inspecting context pressure and model/plan costs, invoking or refreshing skills inline (`$skill` or `/skill`), toggling fast mode live, inspecting active MCP servers, starting side threads, and managing watches or goals—without navigating away from the chat. DougBot already supported channel-level commands (`/relatório`, `/repetir`/`/rotina`, `/pc`, `/mission`, `/summary`, `/plan`, `/pause`, `/resume`, `/stop`, `/remind`) and needed a unified catalog across `@dougbot/client`, `@dougbot/ui`, Web (`apps/web`), Mobile (`apps/mobile`), engine, and runner while preserving DougBot's existing security boundaries.

## Decision

1. **Unified slash-command registry & currency-safe `$skill` triggers (`@dougbot/client`, `@dougbot/ui`).**
   - `packages/client/src/lib/slash-commands.ts` defines `COMPOSER_SLASH_COMMANDS`, `rankSlashCommands`, `parseChatCommand`, `isCurrencyAmountQuery`, and `detectSkillTrigger`, shared by Web and Mobile (with DougBot's `SLASH_COMMANDS` preserved alongside).
   - Ported suite: `/new` (alias `/nova`, zeroed session command alongside `/clear`), `/compact`, `/autocompact`, `/context`, `/skill` (and `/skill:<slug>`), `/reload-skills` (`alias /reload-plugins`), `/fast`, `/model`, `/effort`, `/mcp`, `/watch`, `/clear`, `/side` (`alias /btw`), `/usage` (`alias /usage-limits`), `/cost`, `/goal`, and `/bug` (`alias /feedback`).
   - `/logout` is intentionally **excluded** from chat slash commands so AI account revocation remains governed in Settings › Contas de IA.
   - `packages/ui/src/components/Composer.tsx` extends `ComposerCommand` (`hint`, `keywords`, `group`, `keepOpen`) and adds self-contained `skills?: ComposerMentions` matching `$<slug>` and `/skill:<query>` while suppressing currency tokens (`$50`, `$10k`, `R$100`, `$5-10`, `$20/month`) via `isCurrencyAmountQuery`.

2. **Deterministic skill injection (`packages/engine/src/skill-mentions.ts`).**
   - `extractSkillMentions`, `resolveRequestedSkills`, and `requestedSkillsBlock` resolve explicit `/skill:<slug>` and `$<slug>` mentions outside fenced/inline code blocks and currency tokens (workspace skills take precedence over matching `DEFAULT_KNOWLEDGE` built-ins).
   - Wired into `context.ts` and `cli-session/turn-context.ts`, injecting `# Requested skills` instructing the agent to call `load_skill`—never inlining `houseSkill` body text in prompts (`docs/adr/doug-0063-protected-house-material.md`). Unbound `claude_code` sessions also receive matching `DEFAULT_KNOWLEDGE` entries.

3. **Manual `/compact`, `/autocompact`, and `/context` (`packages/engine`, `packages/db`, runner).**
   - Additive `EXTRA_COLUMNS` (`packages/db/src/client.ts`, `schema/agents.ts`, `schema/cli-sessions.ts`): `agents.auto_compact` (`boolean NOT NULL DEFAULT true`) and `brain_sessions.compaction_instructions` (`text`), avoiding edits to committed migrations.
   - Exposed through `BrainSettings`, `PUT .../agents/{agentId}/brain`, and `GET /organizations/{orgId}/channels/{channelId}/context-status` + `POST .../compact` (`conversation-commands.ts`, `sessions-calls.ts`). Re-enabling `autoCompact` or changing `contextTokens` resets paused compaction brakes on `brain_sessions`.
   - `planPreTurnCompaction` accepts `{ autoCompact }`: when `autoCompact === false`, automatic compaction is suppressed while manual `compactionPending` still executes even on `"native"` sessions or active brakes, forwards `compactionInstructions` over `BrainTurnRequest`, and clears it in `onCompactionResult`.
   - On computer brains with no active/eligible CLI session (or API-mode agents), `compactConversationNow` summarizes visible conversation/thread messages into `thread_summary` (`context/summaries.ts`) without hiding messages.

4. **Claude Code `fastMode`, live settings & pre-turn `/compact` (`packages/providers`, `apps/server/runner/brain.ts`).**
   - `speedFits` (`packages/providers/src/plans.ts`) supports Claude Code `fable` and `opus` models (`CLAUDE_FAST_MODE_MODELS`) in addition to Codex `FAST_MODE_MODELS`.
   - `apps/server/runner/brain.ts` applies `fastMode` live via `apply_flag_settings` (without respawning the CLI process when possible), sets `DISABLE_AUTO_COMPACT=1` when `autoCompact === false`, and executes `/compact [instructions]` before the turn prompt when `compactFirst === true`.

5. **Channel UX (`apps/web`, `apps/mobile`, `packages/i18n`).**
   - Web renders interactive ephemeral cards (`apps/web/src/components/SlashCommandCard.tsx`) for `/context`, `/mcp` (connectors + `useMachineMcps` CLI MCPs), `/watch` (ronda schedule + routines), `/usage`, `/cost`, `/effort`, `/skills`, and `/goal` (channel/thread missions), while `/model` opens `ChangeAiDialog`, `/clear` starts a session, `/side` opens a thread, and `/bug` routes to `/reportabug`.
   - Mobile (`apps/mobile/src/features/chat/ChatScreen.tsx`, `logic.ts`) handles the same commands using native sheets, toasts, and routes (`/agent-ai/[id]`, `/connectors`, `/routines`), and all 14 `packages/i18n` locales include complete translations.

## Consequences

- Agents keep DougBot's durable `thread_summary`, approval gates, house-skill secrecy, and `/mission` workflow intact while exposing coding-harness slash commands uniformly on Web and Mobile.
- `/logout` and destructive account/workspace actions stay gated in dedicated Settings screens.

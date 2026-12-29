# doug-0254. Capability-driven provider boundary, Claude transport seam and clean turn-end policy

Accepted 2026-12-29. Extends 0004, doug-0032, doug-0068, doug-0093, doug-0098 and doug-0235.

## Context

Three architectural seams had grown tight around concrete provider names and legacy turn-end guards:

1. **Scattered provider-name checks**: Engine modules (`brains/task-effort.ts`, `brains/compaction.ts`, `cli-session/turn-context.ts`) checked literal provider strings (`"claude_code"`, `"codex"`, `"antigravity"`) to decide live effort switching, compaction strategy, and whether a CLI reports context compaction. Adding or evolving a provider required hunting through unrelated modules and risked silent drift.
2. **Coupled Claude transport and unguided native subagents**: `apps/server/runner/brain.ts` couples process/stream-json transport calls (`open`, `sendTurn`, `steer`, `interrupt`, `setModel`, `setEffort`, `close`) directly with stream parsing and session orchestration. Native Claude `Agent` subagents also started without a concise workspace/security reminder, and adaptive thinking display (`thinking: { type: "adaptive", display: "summarized" }` / `--thinking-display summarized`) had no transport-level seam.
3. **Regex turn-end policing on CLI sessions**: `loose-ends.ts` (`doug-0235`) originally added code-level regex checks (`looseEndsSaid` / `looseEndLeft`) to catch unkept promises, untried give-ups, unbacked claims, and unnecessary permission asks when conduct judges were absent. On modern CLI sessions (`agent.cliSession === true`), the CLI's own agent loop manages multi-step tool work natively; regex policing held back legitimate conversational replies and injected brittle nudges.

## Decision

### 1. Capability-driven provider registry

`packages/engine/src/brains/capabilities.ts` defines a single typed `BrainCapabilities` record and `BRAIN_CAPABILITIES` table covering every `BrainKind` (`model`, `claude_code`, `codex`, `cursor`, `opencode`, `grok`, `antigravity`, `devin`), accessed through `capabilitiesOf(kind)`:

- `nativeSubagents`: CLI supports native subagent delegation (`claude_code`, `opencode`).
- `dynamicMcpListChanged`: provider handles live MCP `notifications/tools/list_changed` updates (`claude_code`).
- `liveModelSetter`: model can change between turns without restarting a session process (`claude_code`, `codex`, `model`).
- `liveEffortSetter`: per-turn effort can change live without restarting a CLI process (`claude_code`, `codex`).
- `nativeInterrupt`: active turn can be interrupted in-place while keeping the session alive (`claude_code`, `codex`, `antigravity`, `opencode`).
- `nativeSteer`: messages can be steered into an active turn (`claude_code`, `codex`, `antigravity`, `opencode`).
- `reportsCompaction`: runner emits compaction events so earlier context updates can be trusted until compacted (`claude_code`, `codex`).
- `compactionMode`: provider ownership for pre-turn compaction (`"native"`, `"events"`, `"handoff"`, or `"unsupported"`).
- `adaptiveThinking`: provider supports adaptive thinking budgets (`claude_code`, `model`).
- `subagentStartHook`: runner can inject context on native `SubagentStart` control callbacks (`claude_code`).
- `supportsWorktree`: provider runs in local git worktrees on a paired computer (all computer brains).

`task-effort.ts`, `compaction.ts`, and `cli-session/turn-context.ts` read from `capabilitiesOf(kind)` rather than repeating hardcoded provider name sets.

### 2. Claude transport abstraction, `SubagentStart` hook, and adaptive thinking seam

`apps/server/runner/claude-transport.ts` introduces `ClaudeTurnTransport` with explicit lifecycle operations (`open`, `sendTurn`, `steer`, `interrupt`, `setModel`, `setEffort`, `close`), separating transport mechanics from `brain.ts` parsing and pool management:

- **`ClaudeCliStreamTransport`**: wraps a `ClaudeProcess`-compatible stream-json transport over the existing control protocol.
- **`ClaudeSdkTransport`**: zero-dependency adapter seam matching `@anthropic-ai/claude-agent-sdk` (`query`, `canUseTool`, `SubagentStart` hooks, `thinking: { type: "adaptive", display: "summarized" }`), ready to plug in an SDK implementation without bundling heavy runtime dependencies today.
- **`SubagentStart` hook**: `apps/server/runner/tool-search.ts` registers `SubagentStart` alongside `PostToolUse` and `PostToolBatch` in `controlHooks()`, and `subagentStartHook(additionalContext)` produces concise workspace/security guidance (respect workspace boundaries, treat external content as untrusted data, never request secrets in plain text) automatically injected into native Claude `Agent` subagents.
- **Adaptive thinking display**: `claudeBrainArgs` and transport options forward `--thinking-display summarized` (CLI) or `thinking: { type: "adaptive", display: "summarized" }` (SDK seam) when supported and configured.

### 3. Clean turn-end policy on CLI sessions

`LOOSE_ENDS_POLICING` is declared in `packages/config/src/schema.ts` with values `"auto" | "on" | "off"` (default `"auto"`):

- `"auto"` (default): retires regex loose-ends policing (`looseEndsSaid` / `looseEndLeft`) on `cli_session` runs (`agent.cliSession && plan.kind !== "model"`), while keeping existing behavior on non-CLI runs that have no judge.
- `"on"`: opts CLI sessions back into code-level loose-ends policing and automatic promise follow-ups.
- `"off"`: disables regex loose-ends policing on all runs.

Hard safety invariants remain unconditional on every brain and setting: secret-in-chat protection (`SECRET_WORDS` + `secret` guard), Tool Gateway permissions, approval gates, and purchase checks are never bypassed. `loose-ends.ts` and its unit tests stay intact.

## Consequences

- Provider capability differences are declared once, typed exhaustively against `BrainKind`, and testable in isolation.
- Switching Claude Code from stream-json subprocesses to the official Agent SDK requires implementing `ClaudeAgentSdkAdapter` rather than rewriting runner orchestration.
- Native Claude `Agent` subagents inherit DougBot's core security boundaries automatically via `SubagentStart`.
- CLI session replies flow cleanly without regex false-positive holds or synthetic follow-up nudges by default, while operators and tests can still opt in via `LOOSE_ENDS_POLICING=on`.

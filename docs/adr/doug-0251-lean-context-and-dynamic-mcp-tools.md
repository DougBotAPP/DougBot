# ADR doug-0251: Lean Context Budget, Native Harness Preservation & Dynamic MCP Tool Exposure

- Status: Accepted
- Date: 2026-12-29

## Context

Even when running the same frontier model (Claude Opus/Sonnet, Codex, Gemini), an agent's reasoning quality and latency depend heavily on prompt signal-to-noise ratio, tool schema weight, and whether the harness preserves the provider CLI's native capabilities:

1. **System & tool schema bloat.** `DIRECT_TOOLS` in `cli-session/tool-catalog.ts` grew organically to ~75 tools (25–35 KB of JSON schemas on every turn), while system text ceilings in `cli-session-weight.test.ts` ratcheted upward as new features shipped.
2. **Double-indirection for non-direct tools.** Tools outside `DIRECT_TOOLS` remained permanently behind `tool_search` → `tool_describe` → `tool_call({ name, arguments })`, even though MCP clients such as Claude Code support dynamic tool activation via `notifications/tools/list_changed`. Meanwhile, static-list clients (e.g. Antigravity) need a strict 8 KB response ceiling on inline search schemas so results never truncate.
3. **Native harness stripping.** Non-coder work turns dropped Claude Code's native `Agent`, `Task`, `Glob`, and `Grep` tools (`EVERYDAY_BUILTIN_TOOLS`), and `readAnswer` work turns replaced Claude Code's native preset system prompt with a custom `ANSWER_SYSTEM` string, breaking native prompt caching and agentic behavior.
4. **Legacy default.** `CLI_SESSION_DEFAULT` remained `"off"` by default, leaving newly created agents on the judge-heavy legacy turn pipeline unless operators explicitly opted in.

## Decision

### 1. Hard CI Context Budget Lock (`context-budget.json`)

- Commit `packages/engine/src/cli-session/context-budget.json` holding measured UTF-8 byte ceilings for:
  - `systemAppendBytes` (typical CLI session),
  - `dougSystemAppendBytes` (right-hand agent),
  - `dynamicDirectToolsJsonBytes` (dynamic MCP mode), and
  - `proxyDirectToolsJsonBytes` (deferred-proxy MCP mode).
- `packages/engine/test/cli-context-budget.test.ts` measures real outputs from `leanSystem` and `dynamicCatalogList` and fails CI if any value exceeds `context-budget.json`. Adding instructions or schemas requires trimming elsewhere rather than ratcheting ceilings.

### 2. Two-Mode Dynamic MCP Tool Exposure

- Add `McpExposureMode = "dynamic" | "deferred-proxy" | "legacy"` in `packages/engine/src/cli-session/tool-catalog.ts`:
  - **`dynamic`** (clients with `capabilitiesOf(kind).dynamicMcpListChanged === true`, e.g. Claude Code): start with `DYNAMIC_DIRECT_TOOLS` (~12 core conversation, approval, delivery, and orchestration tools plus `tool_search`). When `tool_search` matches deferred tools, `dynamicToolExposure` records them for the run and `apps/server/runner/mcp.ts` immediately refreshes its `McpToolCache` before answering `tools/call`, emitting `notifications/tools/list_changed` so matched tools become directly callable with native typed schemas.
  - **`deferred-proxy`** (static-list clients): list `DYNAMIC_DIRECT_TOOLS` plus `tool_search` and `tool_call`, and cap inline `tool_search` payloads at `MAX_PROXY_SCHEMA_BYTES` (8,000 UTF-8 bytes) via `boundProxySearchAnswer`.
  - **`legacy`**: preserves existing `DIRECT_TOOLS` / `catalogList` behavior for backward compatibility with older runners and existing fixtures.

### 3. Preserve Native Claude Code Harness

- Keep `EVERYDAY_BUILTIN_TOOLS` aligned with `BRAIN_BUILTIN_TOOLS` (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `ToolSearch`, `TodoWrite`, `Skill`, `Task`, `Agent`) so every agent on a work turn keeps native search and subagents.
- Stop overriding `--system-prompt` with `ANSWER_SYSTEM` on `readAnswer` work turns; keep `--append-system-prompt-file` so Claude Code's native preset system prompt stays intact. (`CHAT_SYSTEM` remains restricted to locked tool-less `chat` turns.)

### 4. Default `CLI_SESSION_DEFAULT` to `"on"`

- Change `CLI_SESSION_DEFAULT` in `packages/config/src/schema.ts` from `"off"` to `"on"`, regenerating `.env.example` via `bun run docs:env`. Operators and workspaces retain full opt-out control (`CLI_SESSION_DEFAULT=off` or `organization_settings.cli_session_default = false`).

## Consequences

- Initial MCP direct tool payload drops by ~70%+ in `dynamic` mode (~12 core tools instead of ~75), while discovered tools run natively without `tool_call` wrapper errors.
- Every work turn retains Claude Code's full native toolset and prompt preset.
- Existing tests, multi-tenant scopes, approvals, and Tool Gateway enforcement remain unchanged.

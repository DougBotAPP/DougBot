# doug-0171: Per-agent multi-LLM priority and fallback order

Status: accepted (2026-12-10). Extends ADR 0032 (computer brains), ADR 0041 (plan account standby order), ADR 0086 (agent brain advanced settings), and ADR 0153 (API backup models & failover).

## Context

Previously, failover when an agent's primary AI failed, hit a plan limit, or went offline depended solely on workspace- or owner-level rules (`accounts.use_order`, `agents.brain_account_pinned`, automatic API backup models on the same provider or sibling providers, and API stand-ins). Users could not give an individual agent its own priority list combining workspace API keys and connected computer plans in a specific order, nor isolate one critical agent from workspace-wide automatic fallback swaps.

In addition, auditing existing failover paths surfaced five bugs in multi-provider fallback execution:
1. Cross-provider API failovers could inherit the primary slot's `credentialId`, sending requests to a different provider with the wrong key.
2. `zeroStepEmpty` recovery could overwrite a computer brain's CLI model name with an API backup model id.
3. `"auto"` in backup/fallback model fields was passed through verbatim instead of resolved via `resolveModel`.
4. Proactive API cooldown checks did not skip already cooled-down primary API models cleanly before entering the turn loop.
5. Cross-provider message history could still carry source-provider thinking/signature blocks or image parts when failing over to a provider or model without those capabilities.

## Decision

1. **Per-agent schema (`packages/db/src/schema/agents.ts`)**:
   - Add `agents.fallback_mode` (`"inherit" | "custom" | "pinned"`, default `"inherit"`).
   - Add table `agent_ai_fallbacks` ordered by `position` (`0..6`, max `AGENT_FALLBACKS_MAX = 7` backup slots `#2..#8` behind primary `#1`).
   - API slots (`kind = "api"`): `provider` (required), optional `credential_id` (`null` = workspace default/platform key), `model` (`"auto"` or explicit model id), `effort`, with `machine_id = null` and `machine_account_id = null`.
   - Computer plan slots (`kind` in `claude_code | codex | cursor | opencode | grok | antigravity | devin`): `machine_id` (required), optional `machine_account_id` (`null` = computer's own sign-in where supported; `devin` always requires an account), `model`, `effort`, with `provider = null` and `credential_id = null`.
   - Keep `agents.brain_account_pinned` synchronized as `(fallback_mode === "pinned")`; legacy `accountPinned` input without `fallbackMode` maps `true -> "pinned"` and `false -> (current === "pinned" ? "inherit" : current)`.

2. **Mode boundaries (`packages/engine/src/brains/fallback-chain.ts`, `select.ts`, `executor.ts`, `whatsapp/agent.ts`)**:
   - `"inherit"`: preserves existing workspace backup accounts, API stand-ins, and automatic swaps.
   - `"custom"`: strictly evaluates `#1` then `agent_ai_fallbacks` in `position` order across any mix of API keys and connected computer plans (API <-> API, Plan <-> Plan, Plan -> API, API -> Plan), and stops cleanly once exhausted without leaking into global `use_order`, sibling models, `apiPlanStandIn`, or `rightHandStandIn`.
   - `"pinned"`: binds execution strictly to `#1` with no failover.
   - `adaptMessagesForProvider` strips incompatible provider thinking signatures and unsupported image parts when switching providers/models mid-run, and all five failover bugs listed above are resolved across executor and WhatsApp loops.

3. **Safety, validation & maintenance (`brain-settings.ts`, `credentials.ts`, `machine-accounts.ts`, `workspace-reset.ts`, `outage-wake.ts`)**:
   - Reject slots targeting `system`-mode computers (`brain.fallback_system_mode`), duplicate slots matching `#1` or an earlier slot (`brain.fallback_duplicate`), and lists exceeding 7 entries (`brain.fallback_limit`).
   - Deduplication maintenance (`removeCredentialCopies`, `foldSameLogins`) migrates `agent_ai_fallbacks` references before deleting duplicate credentials/accounts.
   - Workspace reset clears `agent_ai_fallbacks`; `wakeParkedOnAiChange` clears per-run `customFallbackTried` and `activeFallbackSlotKey`.

4. **In-bot configuration UI (Web & Mobile)**:
   - Expose per-agent fallback configuration directly inside each bot's Settings (`FallbackCard` at `?tab=settings&sec=fallback`, linked from `LabProfile`, `BrainDialog`, and Mobile `AgentAdvancedScreen` -> `AgentFallbackScreen`), plus a compact `+N` badge on `AiPanelPage`.

## Consequences

- Agents default to `"inherit"`, keeping full backward compatibility for existing workspaces.
- Teams can assign bespoke multi-LLM priority lists per agent (mixing flat-rate computer plans and API keys with explicit model/effort settings) with clear API-cost warnings when an API key backs up a plan.

## Addendum (2026-12-18): what a fallback keeps and what it costs

- **Effort is kept.** A slot with no level of its own thinks at the level "Automático" chose for the run, else at the agent's own, also when the run moves there midway. A computer's CLI never takes another brain's level: only the slot's or its own.
- **The cache isn't.** Another provider reads nothing of the first one's prompt cache and can't replay its thinking (`adaptMessagesForProvider`), so the first call after a switch pays the whole conversation. The run stays where it moved to, so it pays once.

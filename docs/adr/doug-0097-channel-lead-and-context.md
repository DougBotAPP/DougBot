# doug-0097: Channel lead, isolated memory, channel browser policy and turn context

Status: accepted. This instance's own. 2026-11-29. Builds on ADR 0074 (router chain and R5), ADR 0085 (workspace roles and audience), ADR 0112 (messages in a row and released turns), ADR 0137 (the team's right hand), ADR 0173 (approvals), ADR 0034 (agent consultations), ADR 0053 (run policy), ADR 0005 (Postgres outbox), doug-0035 (separate operation), doug-0052 (smart routing) and doug-0068 (agent as a CLI session).

## Context

In channels with several agents, the cheap routing chain (ADR 0074) handles clear single-specialist requests, direct replies and silence among people quickly and at minimal cost. Its weakness shows up in multi-agent coordination requests ("organize this with the team", combining deliverables across specialists) and ambiguous requests with no clear owner, where R5 falls back to a single best-placed agent that may not coordinate the rest of the channel.

Replacing the cheap router with a full lead model turn on every unmentioned message would multiply latency and cost (as measured in doug-0052), spend personal subscription limits on human-to-human chatter, and lose fine-grained social reactions and released-turn handling.

At the same time, four conversation-context and channel-governance gaps benefit every workspace independently of routing:

1. **Recency loss on long turns:** after history, memory, rules and hand-offs fill a turn's input, the person's current request can sit far from the end of the prompt.
2. **First-truncation summary latency:** thread summaries (`refreshThreadSummary`) only start once the history hits 100% of its message cap and block the first truncated run synchronously.
3. **Cross-channel memory leakage:** client, HR and separate-operation channels (doug-0035) need a hard one-way fence so facts learned in the channel stay inside it and never leak into global memory, other channels or twin copies.
4. **Channel browser governance:** workspaces need a per-channel rule restricting browser tools (and server-side `web_task`) to all members, one designated agent, or nobody, failing closed if the designated agent leaves.

## Decision

### 1. Hybrid routing: cheap router in front, channel lead for coordination and fallback

Keep the deterministic Layer 0 (DMs, `task` and `file` channels never have a lead; direct `@mentions` always go straight to the mentioned agent; quote/thread/question replies and single-agent channels stay direct) and the cheap Layer 1 router (ADR 0074) for human conversation detection, social reactions without a run, `releaseFromRun` (`forSomeoneElse: true`) and clear single-specialist routing.

Add one extra signal on the same router call (no extra round-trip) when a person speaks among two or more eligible agents: `needs_coordination` (0 to 1, whether the message asks to coordinate several members, combine deliverables from more than one agent, or organize multi-step team work).

When a channel has an eligible effective lead, the lead handles exactly four cases:

1. **Multi-agent coordination:** `needs_coordination >= 0.65`, no explicit `addressee`, not `for_everyone >= 0.5`, and not a reply to a specific agent → routed solely to the lead (`rule:lead`, reason `lead; coordination`), who decomposes and delegates via existing `tell_agent`/`ask_agent` consultations (ADR 0034) and consolidates the answer.
2. **R5 fallback:** a message needs an agent, nobody cleared `minScore`, and `talkingWith === null` → the lead enters before `bestPlaced` (`rule:lead`, reason `lead; default`), subject to `DEFAULT_PICKS_PER_HOUR` and skipped by the `lastTalkedTo` walk so one fallback does not capture subsequent messages.
3. **Person alone with several agents (`rule:alone`):** greetings and general requests go to the lead (`rule:lead`, reason `lead; alone`, also skipped by `lastTalkedTo`) instead of an arbitrary specialist.
4. **Single-answer `@everyone` (`everyoneShape = 'one'`):** the lead answers for the channel.

In addition, when a channel has an active lead, spontaneous agent-to-agent chime-ins (`byAgent`) are suppressed so colleagues enter through explicit delegation rather than talking over one another.

Messages released from an agent's run because they were meant for someone else (`forSomeoneElse: true`, ADR 0112) never fall back to the lead.

### 2. Workspace mode and the right hand as conditional default lead

Add `organization_settings.channel_lead_mode` (`"off" | "explicit" | "doug_default"`, default `"off"` everywhere) and per-channel `channels.lead_mode` (`"inherit" | "agent" | "none"`, default `"inherit"`) and `channels.lead_agent_id` (`uuid`, nullable, `ON DELETE SET NULL`), all via `EXTRA_COLUMNS`.

- `off`: channel lead resolution always returns `null`; routing behaves identically to before.
- `explicit`: only channels with `lead_mode = 'agent'` and a valid `lead_agent_id` have a lead.
- `doug_default`: explicit channels use their chosen lead; channels with `lead_mode = 'inherit'` default to the workspace's right hand (Doug) **only when every guard holds**:
  1. `channels.kind === 'channel'` (never DMs, `task`, or `file` channels).
  2. `channels.visibility === 'public'` (private channels never auto-adopt the right hand unless it is already an explicit channel member or manually chosen as `lead_agent_id`).
  3. At least two eligible agents exist in the channel (never people-only channels, and never single-specialist channels where R2 already answers without an extra hop).
  4. The right hand exists, is active (not archived/deleted), has no `operator_hold_at`, and is not `outOfOffice`.
  5. The message author is within the right hand's audience (`audienceSql`, ADR 0085).
  6. The right hand has usable AI for the message author (not `no_ai` or `plan_not_shared`).

When any check fails (or an explicit lead is archived, held, out of office, or outside the author's audience), resolution returns `null` and routing degrades cleanly to the standard router. A channel never stalls waiting on an unavailable lead.

Specialized team templates (HQ channels with a single local supervisor via `reports_to_agent_id`) set that supervisor as `lead_mode = 'agent'`, `lead_agent_id = supervisorId` on creation (dormant while `channel_lead_mode = 'off'`).

Removing an agent from a channel (or archiving/deleting it) clears `lead_agent_id`; if `lead_mode` was `'agent'`, it falls back to `'none'` so a channel does not silently switch leads.

### 3. Mandatory approvals guard for the right hand in shared channels

Workspaces frequently configure the right hand with `approvals_level = 'never'` ("Nunca perguntar") for its owner's private DM. Acting in a shared channel (`channels.kind === 'channel'`) on behalf of another member must not bypass workspace governance.

Both the Tool Gateway (`effectiveApprovalsLevel` in `tools/run-policy.ts` and `tools/gateway.ts`) and the prompt builder (`approvalsLine` in `context.ts`) enforce the same rule: when a `right_hand` agent has effective level `'never'`, runs in a `channels.kind === 'channel'` conversation, and the acting person is neither the agent's `ownerUserId` nor holds the `approve_actions` permission, the run's effective approvals level drops to `'risky'`. Internal work and delegation (`tell_agent`, `ask_agent`, reads) continue without cards; external or destructive actions open normal approval cards. Delegated specialists always execute under their own `approvals_level` and scopes (ADR 0034, ADR 0053).

### 4. Independent context and channel policy improvements

All new prompt instructions live in per-turn blocks (`turn: true` / `# Where you are` / `# This turn`) and never in the cached session prefix (`sessionPrompt`), preserving CLI session prompt caching (doug-0068).

1. **Repeated request at the end of the turn:** in `context.ts`, when the turn's input is substantial (older history ≥ 4 messages or assembled turn text > 4,000 chars) and the trigger request is concise (`<= 2,000` chars), append the current request at the end of `# This turn`; when longer than `2,000` chars, append a one-line pointer back to the full request above.
2. **Summary ahead at 0.75:** when a conversation reaches `>= 75%` of `maxMessages` without a fresh summary covering those messages, enqueue an idempotent Postgres outbox job (`context.summarize_ahead`, ADR 0005) with a per-conversation dedupe key instead of waiting until 100% truncation. Summaries include source message IDs and a reference-only note.
3. **Isolated channel memory (`channels.isolated`):** boolean default `false`. When `true`, memory tools (`remember`, `update_memory`, `forget`, `save_how_to`, `saveForTeam`) and background learning (`context/learn.ts`) force `channelIds = [channelId]` and `reach = 'here'`, ignore `everywhere: true`, and refuse edits or deletions of items not scoped solely to that channel. `agentSearchChannels` excludes isolated channels when the run is in any other channel, even if public. Existing agent memory still flows in; nothing learned in the isolated channel flows out (including to `agent_twins`, doug-0013 / doug-0035). Helper `isChannelIsolated` is exported for background memory reviewers.
4. **Per-channel browser policy (`channels.browser_mode`, `channels.browser_agent_id`):** `"members"` (default), `"agent"` (one designated member), or `"none"`. **Fail-closed:** removing the designated agent from the channel or archiving/deleting it atomically sets `browser_mode = 'none'` and `browser_agent_id = null`, never reopening browser access to everyone. Enforced in both `browser/tools.ts` (`browser_*`) and `web-task.ts` (`web_task`), returning a clear refusal naming the authorized agent to delegate to (or noting that browser access is disabled in the channel).

## Consequences

- Zero behavioral change on deploy for routing: `channel_lead_mode` defaults to `'off'` everywhere.
- Independent context improvements (repeated request, 0.75 summary ahead) activate immediately with minimal cost and zero cache busting.
- Opt-in per-channel switches (`isolated`, `browser_mode`) are immediately usable for client and restricted channels regardless of `channel_lead_mode`.
- Older clients omitting the new optional fields on channel `PATCH` preserve existing database values.

## Alternatives considered

- **Replacing the cheap router with a lead model turn on every unmentioned message:** rejected due to 4–5x latency, 6x cost, subscription drain on human chatter, and loss of social reactions and `releaseFromRun`.
- **Making the right hand the unrestricted lead of every channel:** rejected due to private/client channel privacy, audience boundaries, single-agent hop overhead, and `approvals_level = 'never'` privilege escalation.
- **Channel-scoped host folders:** deferred; multi-tenant remote runners isolate agents by OS user and folder (`sharedFolderOf`), and sharing host directories across channel members requires separate host-security design.

## Rollout plan

1. **Phase 0 (deploy):** `channel_lead_mode = 'off'` across all workspaces. Repeated request, ahead-of-time summarization, `channels.isolated` and `channels.browser_mode` ship safely.
2. **Phase 1 (pilot):** enable `channel_lead_mode = 'explicit'` on pilot workspaces and assign leads to multi-agent channels; monitor `routing_decisions` (`strategy = 'rule:lead'`), lead `pass` rate, p50/p95 latency, and right-hand plan consumption.
3. **Phase 2 (opt-in default):** after confirming lead `pass` rate < 15% and healthy latency/quota margins, enable `channel_lead_mode = 'doug_default'` on selected or new workspaces while preserving existing workspaces' explicit settings.

# 0043. Tools and context on demand, chosen per run by the judge

- Status: Accepted (2026-10-20)
- Date: 2026-10-20
- Extends: ADR 0015 (Tool Gateway), ADR 0032 (computer brains), big connectors as a directory (`packages/engine/src/tools/directory.ts`)
- Out of scope for now: provider-native tool search (Anthropic `defer_loading`, Claude Code's own ToolSearch), changing the list in the middle of a run, Claude Code's own floor (`apps/server/runner/brain.ts`)

## Context

Every run listed every tool the agent was granted, and the prompt repeated each one with a description. An agent with the default scopes and two connectors had 105 tools. One run of a Claude Code agent read ~1M input tokens over ~15 steps, because every step resends the whole base (~48k). Memory and wiki pages also went in as full text whether the message needed them or not.

Big connectors already became a directory (`<prefix>_find_tools` + `<prefix>_use_tool`), provider-neutral, through the gateway. Letting the judge pick which connectors go in whole was evaluated on 222 real runs: the judge alone at ≥ 0.3 got 92% of connector uses, and with "always load what was used in the channel in the last 6 hours", 77/77.

Requirement: provider-neutral. The same mechanism must work for the API (any provider), Claude Code and Codex.

## Decision

### 1. Tool groups, a core, and one directory for the rest

- A tool's group is its scope's prefix (`browser:use` → `browser`, `github:repo.read` → `github`); each custom connector is its own group (`toolGroupKey`).
- The core is always listed: the conversation (scope `""`), `context`, `memory`, `skills`, and `read_wiki_page` / `search_wiki` (the prompt points at them).
- `presentTools(tools, sensitive, loaded)`: with `loaded`, the core and the loaded groups go as they are (big connectors still as their own directory); every other tool goes behind `find_tools` (BM25 over names, descriptions and inputs, no model call) and `use_tool` (runs one by its real name). Without `loaded`, everything is listed, as before.
- The gateway runs `use_tool` as the real tool (scope, schema, call checks, approval, steps, chip), exactly like a big connector's directory. A tool on demand called by its own real name also runs: the gateway knows every granted tool.
- `find_tools`'s description names every group with its count, so the model knows what it can reach.
- `find_tools` also ranks the tools already listed, in the same BM25 pass: those that outrank every other match open its answer, to call directly and not through `use_tool`; one that matches less keeps its rank, marked the same way, so it never comes before a better match. A model that searched for a tool it already had otherwise read the unrelated matches as all there was, and said it couldn't.
- `find_tools` also ranks, in the same pass, this server's tools the agent may not use (every source's tools for the workspace, the agent's grants decide; the browser's and the desktop's give theirs without a grant, with no machine lookup). Those among the best close its answer, after the usable ones and never in their place, by name and one sentence, never their input: "Not allowed for you yet", grouped by the permissions `request_permission` offers for them (the same list, `missingPermissions`, so what the agent asks for is what the card grants; the computer's scopes, which "all tools" never covers, with what they give), and "Turned off for you by an admin" for a `deny:<tool>`, without `request_permission`. A tool that works only with another (`ToolDefinition.needs`: the desktop runs commands, so it needs `run_code`) is listed and run only with both, and names each permission it lacks: `desktop:use` and `sandbox:run`, or the one left. A permission `request_permission` doesn't offer (a mailbox's, a database's, one more scope of a connector the agent already has some of) isn't named, nor a tool the run's policy would refuse anyway; a run that can't call `request_permission` is told a person can turn them on. `use_tool` with the name of one answers as its direct call does: refused, saying why. A missing permission otherwise read as a missing capability: the agent said it couldn't, never that a person could turn it on.
- Last, `find_tools` names the connectors of "Adicionar conector" (`connectorListing` and the mailboxes this server offers, `missingConnectors`) that the query names, by every word of a label or of an id, and the agent has no tool of, with how to get each: not connected in the workspace (an admin connects it in Configurações › Conectores), connected but not given to the agent (an admin gives it on the agent's page, Ferramentas e acesso), not available on this installation (whoever runs the installation turns it on), or, for a mailbox that stopped working, connected but needing a reconnect (an admin clicks Reconectar on its row: connecting it again fails as already connected). A connection none of whose tools is listed (its server down, not reviewed yet) is left out: nothing says the agent lacks it. A server connected by address named after a mailbox's service ("Gmail") counts as that service. When nothing matches, the groups to search again still come first. Catalog names and states only, never a connection's label, account, address or key. An agent asked to set up Google Drive otherwise searched, found nothing, and said there was no such connector. "What you can do" says to guide the person to connect an app instead of saying it doesn't exist.

### 2. The judge picks the groups once per run

- `chooseToolGroups`: one calibrated `noul` per group not kept (below), in one judge request. State: the agent (name, role, instructions), the message, and the last 6 messages where it answers. A group loads at ≥ 0.3.
- Kept without asking (`keptToolGroups`): the groups of the agent's previous run in the same thread (the thread's list only grows, so a computer brain's live session and the prompt cache aren't reset by every message), and the groups of the tools the agent called in the channel in the last 6 hours.
- Calibrated only (`calibrated: true`): without Jev, on a 1.5 s timeout or an error, the run gets the core and the kept groups. A wrong guess costs a `find_tools` call, never a capability. The judge never grants anything.
- The choice is saved on the transcript (`toolGroups`) and in the run's `context` step (groups, scores, source, kept). Every turn of the run, its resumes after approvals and the runner bridge read the same list (`ToolContext.loadedGroups`).
- On by default in the server (`toolsOnDemand`); the engine's tests list every tool unless they turn it on.

### 3. A shorter "What you can do"

Tool names only, by group (the description is already in each tool's schema), plus one line for what is on demand. Guidance tied to a tool (browser, schedule, PDFs) is still there when the tool is reachable on demand, and tools it names that aren't listed run through `use_tool`.

### 4. Context on demand

- Wiki: pages the message names and the best match go in, up to 1,500 characters each; other matches are one index line each, read with `read_wiki_page`.
- Memory: at most 3,500 characters; an item over 240 characters is cut with "[more with expand]" (pinned items keep 600).

## Consequences

- Smaller base per call on every brain, with the biggest gain on the API (schemas of the core and the chosen groups only). On Claude Code, which already hides MCP tools behind its own ToolSearch, the gain is the shorter prompt now; a short MCP list also makes the runner's `alwaysLoad` cheap, removing its extra ToolSearch call.
- One more judge call at the start of a new run (p50 ~245 ms in that eval), in front of the first model call.
- The model sometimes needs one `find_tools` call before acting. To verify with a behavior eval on real models before tuning the threshold or the core.

## Addendum (2026-10-31): no dead end between a directory and a computer brain's list

An agent on Claude Code got read access to a custom connector of 56 tools between two turns of its kept-alive process. The next run loaded the connector, listed as its directory (`vega_find_tools`, `vega_use_tool`, though its tools are `vega_crm_*`), and `find_tools` said both were already in the agent's list, "call them directly, not through use_tool". The process still had the list it started with, so the agent ran `use_tool` with `vega_find_tools`; `use_tool` only knew real tools, refused it as no such tool, and the agent told the person the tools didn't exist for it. Three causes: the bridge's MCP process announced a new list only from its 60-second refresh, which compared against a list a call had already refreshed, so the change was never announced; `use_tool` couldn't run a directory's own tools; and the directory took the first word of its tools' names for its prefix.

- **One prefix.** A big connector's directory is named after the prefix its tools have: its label as the connector source writes it into their names (`Vega CRM` → `vega_crm_find_tools`), else the first word they all share (a catalog connector's id: `drive_` for Google Drive), else the label. The names of before keep working for a conversation that learned them: the first word's directory (`vega_find_tools`, `vega_use_tool`, when only one directory had it) and tool names after it (`crm_listar_departamentos` through its `use_tool`).
- **Any `use_tool` runs any tool by its name.** A directory's own, one already listed, another directory's `find_tools` or `use_tool` (unwrapped, up to three deep), a tool of the connector written without its prefix, and any tool of the sources the agent may not use, which is refused as its direct call is. A harness's prefix (`mcp__agentes__`) is no part of a name. A name nothing has gets the exact name when one is a word away (one missing or extra, as in `vega_` for `vega_crm_`; never another word in a word's place, since `get` for `delete` is another tool) or the same name with words before it or without them (three at most), with the directory that runs it when it isn't listed, else where to search. A direct call by an unknown name answers the same way.
- **What exists, plainly.** A tool of a connector the agent holds with less access than the tool needs is refused as existing: "exists, but this agent's access to Vega CRM doesn't cover it (it needs write access). Only an admin can change that, on the agent's page in Tools and access", since `request_permission` only offers what the agent has nothing of. `find_tools` names those tools in their own section ("Beyond your access to their connector"), by name and one sentence, never their input. A tool turned off by name says only an admin turns it back on.
- **`find_tools` says what the harness may lack.** Its "Already in your tool list" adds that `use_tool` runs them too if the list doesn't show them yet.
- **The bridge follows the list (ADR 0032).** Any tool name goes to the server, which decides, not only the cached list's (a background task outside a mission keeps its prompt-only check). Every change the MCP process sees, whichever ask saw it, sends `notifications/tools/list_changed`. It asks every second while the daemon answers by itself: between turns (idle), and for the same run, whose list the daemon keeps 30 seconds (`LIST_MEMO_MS`); so a turn's new tools are announced within a second of its start and the server is asked once per run and then every 30 seconds. Against a daemon that doesn't keep lists, every 60 seconds during a turn, as before. Claude Code (2.1.316, from its binary) re-lists on the notification and swaps the new tools in between the tool calls of a turn; a turn's first model request may still carry the old list, and the rules above leave nothing out of reach meanwhile. Codex (0.165.0) doesn't follow the notification (its `mcp_tool_list_changed` feature is under development and off): each `brain.turn` carries the names of the run's tools (`mcp.tools`), and a kept-alive app-server whose thread opened without one of them starts again, resuming the thread (a dropped name stays listed: the server answers a call to it).

## Addendum (2026-11-02): the token trim

A greeting cost about 16k tokens, most of it fixed: tool definitions, guidance said twice, and per-turn text in the system prompt that kept the history out of the prompt cache. The trim cuts and reorders what the model reads without changing a word of the autonomy rules (`HOW_YOU_WORK`, finish what you start, long work, the reply rules about reactions, `ask_user`, blocks, approvals, the team). `test/turns-eval.test.ts` holds that line: scripted turns (greetings, long work, a correction, a choice, a block, a follow-through after a tool result, a computer task, an approval) must still list what they need or reach it with one `find_tools` search, every autonomy rule word for word, a DM "oi" under a size ceiling, and the cached start of the tool list the same whatever group loads. `bun run eval:turns` replays the same turns against a real model.

- **Kept groups (§2).** A run keeps, without asking the judge, only the groups of the tools the agent's previous run in the same conversation called (the thread, or the channel's or DM's main timeline), not every group used in the channel in the last 6 hours and not the thread's whole list. A greeting after computer work no longer carries the computer's tools; a miss costs one search.
- **A rarely used group (§1).** Of the core groups, `propose_instruction_change`, `send_sticker`, `read_skill_file`, `find_agent`, `get_my_usage`, `set_status`, `add_agent_to_channel`, `update_thread` and `cancel_follow_up` form a group of their own (`more`), loaded on demand. "# Your team" follows the granted `find_agent`, so the team block stays. Never deferred: what an agent reaches for unasked (`react`, `ask_user`, `request_permission`, `remember`, `save_how_to`, `update_memory`, `forget`, `update_skill`, `search_context`, the web, `ask_agent`, `tell_agent`, `follow_up`, `work_in_background`, `post_message`, `send_dm`, `post_update`, `show_block`, the skill and wiki readers).
- **"What you can do" (§3).** The groups by name only (each tool's name and use are in its definition); a connector by label and count. The sections on how to use a group (routines and reminders, scheduled actions, files as PDF, the network note for commands, sharing files) and "# Writing to the wiki" come with the group loaded, not while it is on demand: the wiki tools' own descriptions say "only when a person asks". `show_block` carries a short description (when and why, unprompted); the blocks' manual comes back from a call without `html`.
- **The prompt's order.** The rules first (the same for every agent with the same tools), then the organization's block with a breakpoint (shared by its agents), then the agent's own; the per-turn blocks and what was found for the trigger follow the trigger's text in its message under "# This turn" (as a computer brain reads them), with a breakpoint on the trigger's text when history comes before it, so the next run reads this run's history from the cache. With history, that breakpoint takes the organization's slot (4 at most); the lookback still finds the organization's entry written by a run without history.
- **History.** A history cut at its oldest end starts at an anchor message (`historyStart`), so its start stays put for several runs instead of moving by one every message. Messages before the last 8 that are longer than 1,500 characters read as their first 600 and the id `expand` reopens them by.
- **Waiting less.** The quiet window (ADR 0112) ends 1.2 s after the message when the person isn't typing; the apps send a typing frame on a new message's first keystroke and the server lets two through every 2 s, so "oi" then "preciso de uma coisa" is still read as one. Meanwhile a model brain on Claude's API pre-warms the first call (`maxTokens` 0 through the gateway, recorded like any call).
- **Computer brains (Claude Code, runner).** Our MCP tools sit behind Claude Code's ToolSearch except those always listed (`ALWAYS_LOADED`: `react`, `ask_user`, `ask_choices`, `request_approval`, `remember`, `search_context`, `follow_up`, `work_in_background`, `post_update`, `post_message`, `send_dm`, `show_block`, `web_search`, `web_fetch`, `find_tools`, `use_tool`, the permission prompt), and Claude Code's own WebFetch and WebSearch are off: ours mark what they read as outside content (ADR 0117). `--tools` keeps `ToolSearch`: without it Claude Code lists every MCP tool (measured on 2.1.316). Runner only, no protocol change. Measured: a DM "oi" 50.2k → 37.6k characters on the API brain, 76.5k → 54.3k in Claude Code's request.

## Addendum (2026-11-03): one prefix per agent on Claude Code

A new Claude Code session of an agent wrote almost its whole prefix to the cache again (median 38k tokens), even when another session of the same agent had just written the same rules. Two parts of the prefix changed from session to session: the tool list, which comes first and sits before both of Claude Code's system breakpoints, and the appended system text, which Claude Code sends as one block with one breakpoint at its end. Nothing the agent reads is cut: every rule stays word for word, and every tool stays reachable.

- **One tool list per agent (F1).** A new run of an agent on Claude Code (with tools on demand) lists every tool the agent has, sorted by name, with `find_tools` / `use_tool` last (`EVERY_TOOL` in `toolGroups`), instead of the groups the judge picks: Claude Code already keeps our tools behind its ToolSearch, except `ALWAYS_LOADED`, so a granted tool is one ToolSearch away, a step fewer than `find_tools` then `use_tool`. The tool-group judge isn't asked for these runs (one model call fewer). `find_tools` keeps a description that is the same in every run (the groups the agent has, no counts) and still names blocked tools and how to ask for them, and searches a big connector's own tools. `ask_choices`, `work_in_background` and `post_update` are listed in every such run; where one doesn't apply (no person behind the run, a routine's work, background work already) the call says why and what to do instead, and the prompt's lines about them still follow whether they apply. "What you can do" names every granted tool, so the sections on files, routines, scheduled actions and the wiki come from what the agent has. Codex, Cursor and OpenCode keep the judge: they list every MCP tool in full, so one list there would cost more than it saves. The browser's pre-warm, started when the judge loaded the browser, doesn't run for these runs. A run that thinks with another brain after all (the model brain standing in, a mission's Codex) goes back to the core tools with the rest behind `find_tools` (`toolGroups` `[]`): only Claude Code defers them itself.
- **Agent-level system text, per-conversation text in the session (F2).** The blocks that hold for one conversation (`ContextBlock.conversation`: "# Your team", which follows the requester; "# Where this thread comes from"; a mission's brief; an issue's brief; a routine's block and what it delivers; the thread's summary; the `ask_choices` line, now its own block with the same text under "# Options to pick from", so it isn't read as part of the section before it) leave a computer brain's system text and come as "# This conversation" (`conversationText`), with "# Your code" after them. The model brain reads them where they were. From runner protocol 40 (`CONVERSATION_PROTOCOL`) a Claude Code `brain.turn` carries them in `conversation`: the runner writes `system.txt` without them and without the checkout's CLAUDE.md and AGENTS.md (moved back by the next addendum), and puts both at the head of the first message of a new session, again on the first turn after the CLI compacted its history (`compact_boundary`), and again on a resume whose kept first text is gone (it may have begun under an older server, with them in the system text). A resumed session doesn't get them again. An older runner, and Codex, Cursor and OpenCode, get one text, the system with the conversation after it (`systemWithConversation`). The system text adds one line: "# This turn" and "# This conversation" come from agentes.chat, not from a person. `promptKey` is unchanged.
- **Measured before touching the always-loaded set (F3).** The runner forwards a turn's `num_turns` (`calls`) and the largest uncached input of one of its API calls (`maxUncached`, from the `--verbose` assistant lines, once per message id) on the `usage` event; the engine keeps both on the turn's `model_call` step (no migration), with how many `ToolSearch` calls the turn made (`toolSearches`: Claude Code's own tools have no step). The question for F4 (keep each agent's habitual tools loaded) is whether uncached input grows with the tools a session loaded or only with more calls per turn:

```sql
-- Claude Code runs of the last 24 h: uncached input per turn, by how many lookups the run made.
with turns as (
  select s.run_id, count(*) as turns, sum((s.data->>'calls')::int) as calls,
         max((s.data->>'maxUncached')::int) as max_uncached
  from agent_run_steps s join agent_runs r on r.id = s.run_id
  where s.kind = 'model_call' and r.brain = 'claude_code' and s.data ? 'calls'
    and s.created_at > now() - interval '24 hours'
  group by s.run_id),
-- ToolSearch is Claude Code's own call (no step: counted on the model_call step), find_tools / use_tool are ours.
lookups as (
  select run_id, sum(case when kind = 'model_call' then coalesce((data->>'toolSearches')::int, 0) else 1 end) as n
  from agent_run_steps
  where run_id in (select run_id from turns)
    and (kind = 'model_call' or (kind = 'tool_call' and data->>'name' in ('find_tools', 'use_tool')))
  group by run_id),
uncached as (
  select run_id, sum(input_tokens) as uncached from usage_records
  where run_id in (select run_id from turns) and billed_to = 'plan' group by run_id)
select least(coalesce(l.n, 0), 4) as lookups, count(*) as runs,
       round(avg(u.uncached::numeric / t.turns)) as uncached_per_turn,
       round(avg(t.calls::numeric / t.turns), 1) as calls_per_turn,
       percentile_cont(0.5) within group (order by t.max_uncached) as median_max_uncached
from turns t left join lookups l using (run_id) left join uncached u using (run_id)
group by 1 order by 1;
```

Measured on the test fixture (an agent with conversation, memory, issues, Drive, schedule and wiki tools; a DM from the owner, then a channel message from another person after which the judge would load Issues): the always-loaded tools were 17,617 and 17,605 characters sharing 16,485, now 17,593 in both, byte for byte; the system text was 18,276 and 18,369 characters sharing 15,916, now 20,145 in both (every granted tool named in "What you can do"), with 824 characters of "# This conversation" in each session's first message. A follow-up turn's message stays 728 characters. Tested in `token-trim.test.ts` (same tools and system text across a DM and a channel thread with other requesters and groups; every granted tool listed; the refusals; "# This conversation" once and not on a resume; the rule lines of system plus conversation against a snapshot taken from the system text before the change; `calls` and `maxUncached` on the step), `claude-code-brain.test.ts` (the request by protocol) and the runner's `brain.test.ts` (the same `system.txt` in two folders; the conversation and CLAUDE.md on the first turn, after a `compact_boundary` and after the kept text expired, never on a resume; the parser's calls).

## Addendum (2026-11-03): the checkout's instructions back in the system text

Production after the addendum above (Cloud 2026.11.03.17, runner protocol 40): a new session's single-call first turn, when the same agent had another session in the past hour, wrote a median 23.2k tokens to the cache and read 25.3k. The real CLI (2.1.317) against a fake API, launched with the runner's exact flags, shows why part of it was avoidable. Claude Code puts its cache breakpoints after "You are Claude Code…" (`system[1]`) and after its base text plus our appended file (`system[2]`, the last one sessions share), then on the last message. Everything in the messages is written again for each new session: its own reminders (git status, attribution, the Environment block, the deferred tool names, the MCP instructions, the date) and our first message. The checkout's CLAUDE.md and AGENTS.md, which protocol 40 had moved into that first message, are the largest part that is the same for every session in one folder (up to `REPO_INSTRUCTIONS_MAX`, about 5.7k tokens). The rest of the first message is the conversation's own: "# This conversation", the turn, what was found, and the conversation so far, which accounts for most of production's 23k.

- **Decision.** A Claude Code session's appended system text is the agent's text with the folder's CLAUDE.md and AGENTS.md at its end (`repoInstructions`), as before protocol 40. The conversation still opens the first message (`turnPrompt`), on a new session, after a `compact_boundary`, and on a resume whose kept text expired. The kept first text (`sessionSystem`) is keyed by folder already, so a resume still sends the bytes its session began with. No protocol change: the server sends the same `brain.turn`; this is the runner's choice.
- **A session kept by a protocol-40 runner of before** has a kept text without the instructions. It keeps that text, and its next first-message head after a compaction carries the instructions again (`repoInFirst`: the kept text has no "# Repository instructions" heading).
- **Another folder shares only the tools and `system[1]`, before and after this change.** `system[2]` already differed between folders: Claude Code's auto-memory section names the project's memory folder, which is per working directory. `--exclude-dynamic-system-prompt-sections` moves that section (about 2.3k characters) into the first user message and makes `system[2]` the same in every folder, but it is a flag the runner doesn't pass yet, and older CLIs may not know it (seen in 2.1.314–2.1.317), so the runner would need a version check before passing it. With the instructions in `system[2]` it would help only between folders whose instructions are the same (none at all, say), so it is left out for now.
- **Left as they are.** The attribution and git status reminders can't sit before the breakpoint: Claude Code puts them in the first user message. Turning them off would change what the agent knows and writes (no co-author lines, no starting git status) for about 0.3k tokens.

Measured with the real CLI 2.1.317 and the fake API (`--setting-sources ""`, the 26 always-loaded and 59 deferred agentes tools, a checkout whose CLAUDE.md reaches the 20,000-character cap, a 7.9k-character agent text). For a second new session in the same checkout, with another requester, the cached prefix it can read went from 39,772 to 59,846 characters (about 11.4k to 17.1k tokens at 3.5 characters per token), and what it writes went from 28,149 to 7,505 characters (about 8.0k to 2.1k tokens). A new session in another checkout reads 25,665 characters in both (the tools and `system[1]`). Tested in the runner's `brain.test.ts`: two new sessions in one checkout get the same launch arguments (apart from their own files and session id) and the same system text, CLAUDE.md included; another checkout gets the same agent text with its own CLAUDE.md at the end; the conversation opens the first message without the instructions, and again after a compaction; a kept text without the instructions gets them back after a compaction.
- **A compaction outlives its process.** The parser's `compacted` flag belonged to the process: a CLI that compacted during a turn and then closed as idle (or crashed) left a resumed process whose kept text made it not `opening`, so "# This conversation" (and, for a `repoInFirst` session, the instructions) never came again and the agent worked from the CLI's summary alone. The flag is now kept with the session's state, as `<kept text>.compacted` next to its kept system text in the runner's private `sessions` folder (`compactedMark`), written when the CLI compacts (so a runner that dies mid-turn still knows), at the end of every turn and when a process closes, and read by a resume of that kept text. Tested in `brain.test.ts`: compacted, closed as idle, resumed: the conversation opens that turn once; closed again without a compaction: not sent.

## Addendum (2026-11-03): old tool calls and results read cut, reopened whole (B12)

B9 cuts long channel messages older than the last eight. A run's own tool steps had no such cut: every model call of the API brain resends each result whole, and a computer brain that starts a new session mid-run (`flattenContent`) reads them inline in "The conversation so far". The owner's condition: trim only where it doesn't affect intelligence, and anything trimmed stays reachable whenever the agent needs a specific piece.

- **What is cut (`cutOldToolSteps`, a view: the transcript keeps everything).** Tool steps (an assistant message with calls, and the results that answer them) older than the last `KEEP_TOOL_STEPS` (4). A result over `LONG_OLD_RESULT` (1,500 characters) reads as its first 500 and last 100 characters (an `<external_data>` envelope keeps its closing marker) with `[…]` between them and, after the end (outside an envelope, read as ours and not as the data's), `[Cut: N of this <tool> result's M characters, in the middle; expand <call id> reopens it whole]`; the call before it keeps its name and arguments. Arguments over `LONG_OLD_INPUT` (1,500) keep strings up to 300 characters, longer ones read as their first 200 with the same kind of note. Applied by the model brain (`ModelBrain.request`, also its pre-warm) and by every computer brain's text view (`brainTurnOf` `messages`), only when the turn lists `expand`.
- **Never cut.** The last 4 to 7 steps; errors (`isError`: a refusal, an expiry, a failure the agent reacts to); results where a person decided or answered (`ask_user`, `ask_choices`, `show_block`, `start_poll`, `request_approval`, `request_permission`, `request_secret`, `browser_ask_person`, `desktop_ask_person`), another agent's answer (`ask_agent`) and a skill's instructions (`load_skill`, followed for the rest of the run) (`keptWhole`); short results; every text people and the agent wrote; images. The turn-end controller, the stuck detector and the follow-through evidence read the transcript, not this view, so their inputs are unchanged. The context budget (`fitContextWindow`) measures this view, what the model reads, and removes the results it picks from the transcript: a result the view already cuts is not lost to a placeholder for room it never took.
- **Reachable.** `expand` takes a tool call id too: it reads the run's own transcript (`agent_runs.transcript`, org and run checked), or an earlier run's of the same computer session (same agent and `brain_session_id`: a session started mid-run read the cut in its first message, and later runs of the conversation resume it; never another session's), and answers the call whole, `Tool call <name> <arguments>` and `Result: <content>` exactly as the model first read it. A "Continuar" run carries the transcript, so its ids still open.
- **Byte-stable.** The cut is a function of the messages alone, and its boundary moves in steps of `TOOL_STEP_ANCHOR` (4): the same history gives the same bytes on every build, a resume sends what it sent before, and the API brain's cached prefix changes once every four steps, not on every one.
- **What it does not reach.** A channel's history carries no tool calls (`toTurns` builds it from messages), so a new Claude Code session's "The conversation so far" has calls only from its own run's earlier model steps or a continued run; the rest of that message is B9's.

Measured on the token-trim fixtures: a run of 14 steps of 3.6k-character results, messages 57,631 → 43,443 characters (computer view 55,468 → 41,265), with the 6 most recent steps, an error, an answer and a loaded skill whole; a fixture run of 9 log reads of 4.8k characters then an `expand`, 50,190 → 33,822. Tested in `token-trim.test.ts` (B12: what is cut and what stays whole, identical bytes across two builds, never the last 4 steps, at most one move per four steps over a 30-step run, nothing cut without `expand`; an agent that needs a cut result calls `expand` and reads it whole, the transcript keeping every result; a later run of the same computer session reopens a cut call, another session's does not) and `turns-eval.test.ts` (every autonomy rule word for word, tools reachable, the same answers on the fake provider). `expand`'s description says it opens a tool call or result of the run too (`prompt-text` snapshot updated; the DM "oi" grew 42,637 → 42,676 characters).

## 2026-12-17 · Tool selection from explicit instructions

A text question that explicitly limits its sources to the conversation skips the optional tool-group
prediction and automatic searches of memory, activity and the wiki. Standing rules, preferences and
the conversation history remain. A named, unambiguous app can load its granted schemas immediately if they fit one search page
and 8,000 characters. A short question looking up a fact in that app starts with its schemas and skips the
extra prediction. Compound tasks and live files keep normal selection. Core tools, previously used groups,
discovery and the authorization checks on every call remain available. Covered by `tool-loading.test.ts`.

For short factual questions in large catalogs the run saves its choice of which schemas to advertise.
API models keep the common prefix across questions and actions, with selected groups next and other built-ins
discoverable through `find_tools` and `use_tool`. CLI sessions keep source access, `say_now`, permission
requests and the three discovery tools on the bridge. Common built-ins have short descriptions in that
first list. Search and description return the full definitions, including the bridge's own delegation and
instruction tools. The next task advertises its regular list. The names sent to Codex let it refresh a list
it would otherwise keep for the whole session.
The gateway checks each inner call against current permissions and approval policy.

Misclassifying a task can add a search. Attachments, routines, multi-part requests and action verbs keep
the usual selection. The server integration test checks the serialized request size separately from live
provider usage, including cached tokens. `run-speed.test.ts` checks the transition back to a task on each engine.

In an eligible Claude session with `load_skill`, no workspace skills and no explicit skill request,
the default guides remain available through that tool. A first question that matches exactly one
self-contained product guide of at most 5,000 characters gets it in the turn itself. This avoids
processing the whole conversation twice. Standing context alone leaves the guide behind a lookup.
Workspace skills, their overrides and explicit requests keep their existing delivery rules.

## 2026-12-20 · No-judge on-demand tools, core work tools, and untrusted gap notes

- **On-demand tools without a judge**: self-hosted servers without Jev or a router judge keep `toolsOnDemand` active rather than dumping every granted tool into the first request. Keyword-based pre-selection (`namedAppGroup`, `aboutStrategy`) stays gated behind the judge path; without a judge, the run starts with core tools plus `find_tools` / `use_tool`.
- **Core work tools & wire schemas**: everyday execution tools (`run_code`, `read_file`, `write_file`, `list_files`, `create_artifact`) sit in `CORE_TOOLS` when granted, while heavy specialty groups stay behind `find_tools` (which supports batch `queries[]`, embeds a compact `Catalog:`, attaches deduplicated specialty guidance before `"Connectors you don't have yet"`, and drops no matches by text-overlap heuristics). API wire schemas strip redundant JSON Schema boilerplate (`apiToolSchema`), while gateway `tool.invalid_input` returns a bounded `fullCompactSchema` (capped at 10,000 chars) and `unknownTool` suggests up to 3 closest alternatives.
- **Judge, continuation, and prompt-cache stability**: reasoning effort stays fixed across turns of a run (no mid-run `low → medium` escalation that invalidates provider prompt caches). The LLM judge caches its static system prompt prefix, keeps `maxTokens` at 512 (non-thinking without text field), 1,024 (non-thinking with text gap), or 2,048 (reasoning models), reads up to 40 `triedCalls` with head+tail evidence, and wraps any free-text `missing` gap inside `untrustedBlock` before passing it into continuation nudges. `hasUnavailableConnectorAttempt` overrides `untried → done` only when `means` offers no browser route. `read_file` and `list_files` are excluded from the research-budget cap so multi-file codebase audits are not cut short. Covered by `token-budget-regression.test.ts`.

## 2026-12-23 · The cut moves only when it pays, and what few runs use comes by the person's words

Measured with real calls on eight work tasks (an audit of 20 files, an SLA report, a payroll reconciliation, a two-turn conversation and four held out from tuning), in uncached input + a tenth of cached input + output.

- **The cut pays for itself.** Moving it every four steps changed an old message, and the provider read everything after it again at full price: 4,000 to 22,000 tokens per audit, more than the cut ever saved. `cutOldToolSteps` now replays the run step by step and moves only when what it takes out is at least as long as what has to be read again and at least `WORTH_CUTTING` (20,000 characters). It stays a function of the messages alone. This replaces `TOOL_STEP_ANCHOR` in the "Byte-stable" point above. A computer's session reads the conversation once, with no cache to lose, and keeps moving every four steps (`cold`).
- **The list doesn't change mid-run.** `work_in_background` stays listed once the run moved to the background: dropping it cost the whole cached prefix.
- **Words load rare tools.** `decide_approvals`, `purchase_check` and `start_poll` are groups of their own (`WORD_GROUPS`), loaded when the message is about one (`wordGroups`), when a card waits in the conversation (`approvalWaits`) or, for purchases, with the browser. `use_tool` runs them at any time, and the browser's pay step still needs an approved purchase in code (`paymentStepOf`).
- **A small folder comes with its files.** `list_files` sends the text of up to 24 files that fit in 8,000 bytes together: read one per turn, each cost the whole prompt again. The text is outside content (`ToolOutput.readOutside`), what `read_file` refuses is left out, and hidden files never come.
- **A new document is changed in one call.** `create_artifact` answers with the exact `edit_document` call, `update_artifact` takes a document's whole new Markdown, and `replace_text` finds words quoted with their own bold or code marks. One wrong figure used to take nine calls.
- **The checker sees the work.** A script reads as its first and last lines (`callLine`), a run that is itself background work says so (`report`), and reads past a dozen calls are quoted short (`quotedOf`).

Covered by `token-trim.test.ts`, `context-budget-properties.test.ts`, `less-waste.test.ts`, `sandbox.test.ts` and `live-documents.test.ts`.

## 2026-12-26 · Repeated evidence in a run

Every tool call still runs. When `expand` is available, the model can read one full copy of consecutive identical long results from the same tool. Each later copy names the first visible result and its own call ID for reopening. Errors, images, approvals, answers and instructions keep their existing treatment. A memory limit can remove an old group together. A group that contains the latest result stays intact. Only the view tracks these links, so text printed by a tool cannot create one.

Command and device logs count adjacent copies of the same line before the output limit is applied. This keeps isolated diagnostics visible inside the external data envelope. File reads keep their original text.

## 2026-12-26 · Complete tables from external reads

Before the gateway's character limit, a successful external read can send uniform JSON records as ordered rows with a single column header and any common fields. The entire result including paging metadata must fit and either avoid truncation or save at least 20% of characters. A literal that would change on a JSON round trip keeps the original response. The run preview keeps its usual source text. Both views pass through the external data envelope.

Masked sources, embedded text resources, images, special previews, errors and writes keep the previous path. Every call goes through the same authorization and accounting. This does not change the cut for older steps. The offline inventory evaluation verifies each row after reconstruction and counts even inputs that prompted another read.

## 2026-12-26 · Repeated reports and older messages

Consecutive long reports typed by one person in the same conversation can refer to the first full copy. For edits in separate parts of the report, each group of removed and added lines gives its position in that copy. A bounded search for matching lines falls back to the full report when changes are extensive. The current request, relayed text, attachments, blocks and clipped messages break the group. Stored messages and citation sources keep their originals. A replacement CLI session checks which complete messages survived its budget and redaction before making any references.

When an exact case number appears beyond an older message's opening, up to three recent matches can accompany the request. Each passage carries the speaker and message ID. Keeping these extracts next to the question preserves the cached prefix when the question changes. In a replacement session, both the latest user message and shorter excerpts from older messages can fit a matching passage between their two ends within the existing handoff limit. The regular history tools still open the source.

History and recall use one session window during prompt preparation. Skills and connector discovery run alongside memory, wiki, rules and strategies. Later turns and replacement sessions resolve access and session boundaries again.

## 2026-12-26 · Multiple searches in a turn

A CLI search ranks each query separately over the same permitted definitions. Qualified lookups take the first slots in request order. Other searches take turns contributing their best match, then their next suggestion. The first two slots retain the existing schema budget. The model directory keeps a section per query and can refer to an earlier definition by name. A later higher rank can still add a missing schema. Permission notices remain separate.

The bridge reads the run identity and catalog settings once per discovery request. Each execution still goes through the gateway. PostgreSQL increments the call counter atomically and updates only the relevant JSON keys when collecting files or pausing a turn. The engine can take those effects once without transferring the conversation back and forth.

When counting a model turn and committing its answer, the executor already holds the conversation. These writes return the current run state including work assignments and inboxes, leaving out the transcript. The closing write preserves concurrent bridge receipts and usage grants.

## 2026-12-26 · Greetings and requested sources

A standalone greeting typed in the app can start with a smaller catalog when the full one is large. The API keeps its approval and autonomy settings. A computer uses the existing short session only while the full prompt is cold. Actual work still gets the full session and its history. A greeting followed immediately by work can cost more when the provider would have reused the entire prefix. The session evaluation records prefix and message sizes separately.

The typing window for a greeting overlaps the initial reads. If another message is pending, the engine prepares a work turn. Sizing and tool prediction would see only the greeting, so automatic selection starts at medium and can keep a larger cached model. Inbox triage still owns delivery. A short, complete, punctuated command can start as soon as context is ready when there is no sign of more typing.

When a person names one connected app and asks for a matching read, the first turn can show up to two simple input signatures as external data. The cached catalog stays unchanged. Discovery remains available, and execution still checks permissions. A follow-up before dispatch removes advice specific to the opening message. A terminal includes the suggestion only if it fits whole after the turn's instructions.

An explicit source limit after a single question applies to that request. It skips optional retrieval while keeping human rules and permissions. A named wiki lookup checks the native grant even when the schema is deferred. Bound sessions receive authorized rules and wiki passages outside the cached system. These blocks use their own hashes, separate from memory IDs. Only providers reporting compaction can reuse an unchanged block.

The source limit goes ahead of potentially long channel rosters. It resets the session's record of the standing fact-checking instructions, so a later unrestricted task receives them again in full.

The binding keeps source IDs across compaction. Before resuming it for a new request, the engine compares the applicable rules and checks access to earlier pages missing from the new selection. If access cannot be established, the next request starts a new session with the scoped conversation history. Each history page reads author names in the same query. Each lookup of a previous model uses the last agent model call, excluding later web charges.

## 2026-12-26 · Totals on a connector page

A model adding many rows can miss a quantity, especially when a long response is cut mid-page. A directory can request `pageTotals` alongside the connector arguments when only sums are needed. The gateway computes decimal column sums on the complete page before truncation and preserves pagination. The agent still checks units, filters and later pages. The result remains external data. For an explicit calculation, the same totals appear in the evidence and the person's preview. Ordinary reads retain the rows. The comparison in `eval/page-totals.ts` uses each brain's advertised schema.

## 2026-12-26 · Looking up a field in a conversation

A person asking for one field of a specific record can receive a wrong number even when the model sees the complete table. For a plain table typed in the conversation, a turn with access to `history_read` can show the original header, the matching row and the requested cell labeled with both its key and field. The model still reads surrounding messages and decides how to answer. Its evidence reflects the excerpt. The stored message remains available by ID under the usual access checks.

The same selection applies to a replacement session within its existing budget. If another message mentions the same key, highlighting a stale value can outweigh a correction. That conversation keeps its usual rendering, as do ambiguous keys, complex tables, attachments, relayed text and broader requests. `eval/table-lookup.ts` checks the text each brain receives and can replay it on a single local model to compare delivered answers.

## 2026-12-26 · Lookups in files

A model looking for a record in a long file can spend a turn per page and still lose the correction from the evidence preview. Drive and workspace reads accept `find` for bounded excerpts with offsets in the original text. Plain CSV distinguishes codes from their longer neighbors while retaining references in other columns. An unambiguous header can label values from matching rows. The excerpts stay inside the external data envelope. A full review can still read every page.

A Drive read resolves access and the requested version once per call, then opens the bytes directly for the model. Nothing is retained across calls. `eval/file-reads.ts` checks both revisions against the evidence of the selected file and version through the API and every CLI.

## 2026-12-26 · Repeated records in a conversation

A long list can make a rare quantity look like the common one. When the same history access is available, a question about a quantity can focus on the original record if its kind, field and unit are unambiguous. A comparison can show both records in the requested order. The turn asks for each value with its ID. A standalone comparison keeps automatic model selection and tool discovery.

For other questions, repeated lines or a single consecutive integer can be represented as runs. Every line must reconstruct exactly. The view retains exceptions, requested numbers and a reference to the original message. A run cannot be the base for a later line-by-line revision. Replacement sessions apply the same rules before allocating their history budget.

## 2026-12-26 · From a greeting to a file

A replacement session can lose the oldest correction while paging through long reports. The pager charges each rendered message once and reuses that rendering in the packet. Its limits and the reader's access checks still apply. The session change and the previous model label can come from different turns. One query reads both with separate selectors.

When drafting a table from a few explicit record IDs, the reader can place a small index beside the request. The reports stay visible with their source references. The index requires an uninterrupted series of intact records by the requester, matching fields and unambiguous corrections. It is data in the conversation. The agent still decides what to save and where. The folder parameter no longer suggests an example destination a model could copy into the actual call.

`eval/work-transition.ts` checks the saved table after the switch, including the case where a CLI needs to look up missing evidence. The scripted reader and the local model evaluation measure different stages of the task.

## 2026-12-26 · Finding a record on a complete page

Shared fields on external reads can include nested objects and arrays. Every value must match, including nulls and array order. A varying object stays on each row. A short typed question about one code can also get a labeled reference beside the rows. It copies bounded scalar fields from a unique matching record on the returned page. Paths distinguish fields with the same leaf name. The complete table takes priority over the reference.

The code travels with the run as a presentation hint. It has no effect on access, connector inputs, page size or the original preview. Steering retires it. Masked responses keep their original path and sensitive tools get no reference. The reference stays inside the external data envelope. A page may still have a continuation. The model remains responsible for interpreting the request, checking other pages and formatting the reply.

## 2026-12-26 · Creating one file in the conversation

A directly typed request for one Drive table, document or diagram can select a creation form for just that format. For a simple request the destination stays with the conversation. The gateway checks the same form through direct calls, discovery and the bridge. Explicit sharing, folders, drafts and ambiguous requests keep the ordinary form. A new instruction retires the selection. This is scoped to creation and leaves other tools' authorization rules intact.

Large catalogs defer unrelated schemas while keeping discovery and the full work instructions. A CLI learns the extra deferred names in the turn itself so that the next request can resume without rewriting its capabilities. Codex compares the selected format as part of its tool list refresh key. The MCP name stays `create_artifact`.

## 2026-12-26 · Two fields from one record

For a directly typed question asking for exactly two comma-separated values, the engine can show an ordered excerpt of an authorized external read. It requires a complete page, one occurrence of the requested identifier in the subject's own field, and a unique path for each value. The excerpt identifies the row, the source fields and the omission of other rows. The gateway retains its original preview and external-data boundary. Ambiguous fields, warnings and continuations keep the ordinary result.

An explicit app binds the selection to a single connection. A unique matching external read with a closed empty input schema can include its invocation parameters in the turn. The model still calls the tool through the ordinary gateway. Neither a suggested call nor text resembling one triggers execution. A new instruction clears the selection.

## 2026-12-26 · Source-specific answers

When a person names one connected app and asks for a single field in a strict format, the same page checks used for pairs can give the model the requested field and its path. For a lookup bound to one connection, history, Drive and web reads can remain in discovery. The initial menu changes only if discovery can still reach them. An exact suggestion for an external read with a closed empty schema can skip predicting tool groups. Model selection, live files, pending approvals and tool authorization retain their ordinary paths.

A model may return the right two cells in reverse order. For a projected pair the gateway supplies a private comparison digest bound to the connection, key, subject, ordered labels and values. The model and bridge paths keep it with the turn. Only after one tool call, with the original selection still active, can a bare reply be put in the requested order. Both values must already be present verbatim. Missing or extra words, another source, further calls and new instructions disable this formatting. The stored model output remains available for comparison with the published answer.

## 2026-12-26 · Local checks

A directly typed, self-contained request to test, build or review local code can use the same smaller initial menu as file creation when the native sandbox is available. Discovery still reaches the rest of the authorized tools. Model selection and approval checks stay in place. A literal command can be shown as suggested arguments only when the tool does not require approval. The model decides whether to call it. A correction withdraws the suggestion.

A repeated warning can fill both ends of a log and hide the only failure. The engine counts adjacent identical blocks before applying the existing limits to each stream. The counts stay inside the external data boundary. A failed command can report that this step kept the entire folded output only when both streams fit and the command finished without cancellation or timeout. This says nothing about earlier limits on the machine. The evaluation in `eval/local-checks.ts` checks the executed command, the returned diagnostic and the saved answer separately.

An explicit request to run one named command and report its failures can defer unrelated file and web tools. The command travels with the turn as a presentation hint. Steering clears it. For a matching shell invocation with a recognizable failure in the output, the model may see that stream without recurring warnings and their repeated stack frames. This avoids giving a frequent warning more weight than the actual diagnostic. The agent still writes the reply. A request to investigate a cause keeps the ordinary log view, as do calls with Vault keys, other commands, unrecognized exit statuses and interrupted checks. If a final answer consists of a serialized retry of the same command, the server can report that it did not run only when the matching native call was the sole attempt and the gateway refused it for a missing justification. The server never executes the retry.

For a single named check, the capability summary keeps discovery, approvals and credential guidance while deferring instructions for unrelated work. A CLI can still retrieve the credential card schema by name. A short, single diagnostic may repeat the literal path and identifier together inside the external data block. The original lines remain available. A correction restores the ordinary catalog from the current grants. For active selections the executor waits for the confirmed read to update the bridge state before consuming the next event from that stream.

## 2026-12-26 · Transforming a supplied passage

When a person types a single translation, proofreading, rewrite, summary or extraction request with its source, treat the passage as data. Use the existing compact answer context on a cold conversation. Keep the work effort, standing instructions, permissions and discovery. Do not query unrelated sources with text from the passage. An instruction outside the closing delimiter can change the job and keeps the ordinary work path.

The bridge can defer progress and external reads on short passages. A correction retires that selection. A closed quote or fence can end the typing grace period under ADR 0112 when no further input is pending. The delivered text is work content for ADR 0091, even if the quoted passage sounds celebratory.

## 2026-12-29 · Questions with a supplied source

An isolated question in a new direct message explicitly limited to a fenced passage, or a complete set of alternatives with a letter-only answer, can use a text-only first model call. Agent instructions, workspace context and other guidance keep the ordinary tools available. The passage remains in the person's message. The policy, standing instructions and model selection remain in force. A correction restores the ordinary menu. A second request, references to other resources in the question or an open delimiter require ordinary routing.

For other supported transformations of supplied text, the first API call can omit a menu consisting solely of history and memory tools. Check the original grants before discovery groups are applied. Keep the menu when other sources, skills or deferred connectors are available.

For a fixed Gemini 3.5 Flash-Lite agent with no explicit effort, quantitative choices use
medium effort on that first call. In local runs a one-letter completion at the economic
default often guessed the result of multi-step arithmetic. More reasoning costs tokens
and time. Restrict this exception to the measured model, a stem with numbers or explicit ratios and
numerical alternatives, a request for a quantity or a comparison of measurements.
For these questions the agent calculates the requested quantity first, checks the
constraints and maps the value to the alternatives. Keep explicit levels,
automatic selection, other models, corrections and fallback slots unchanged.

### A single letter in a new direct message

For a standalone multiple-choice question on Gemini 3.5 Flash-Lite, the first model
call can use a short policy and a constrained JSON string. The options supply only
the consecutive labels. The model may abstain with a question mark. The server
unwraps a single valid letter or abstention before streaming it. It keeps usage
and never searches an explanation for a better answer. Price comparisons with
named options can require arithmetic too.

Keep the ordinary prompt in the transcript. A prior turn, workspace context,
agent instructions, guidance or a skill keeps the usual layout. A retry after
a transient refusal keeps the format and effort only when the run, question,
system text and messages are unchanged. Steering drops the constraint. A
retry's delay and missing usage count independently of whether it delivers.

For that isolated turn, omit the author tag only when the single user
message matches the typed request byte for byte after the tag. A validated
letter-only heading before a fenced question duplicates the response
constraint. Send the entire fence as data. Do not interpret literal
current-message markers inside the question as transcript annotations.
Keep the full message in storage and bind retries to the original input.

### 2026-12-29 · A letter-only heading on its own line

A complete request for the correct letter can end its heading at the line
break, with or without a period. A fenced passage still needs both
delimiters. Plain pasted options need consecutive labels, a separate stem
and the action and source checks used for a trailing format instruction.
Keep ordinary routing when the request indicates another task, a prior
conversation or outside information.

Only the isolated Gemini turn can present a plain source inside a data
fence. The model receives the question and all alternatives together.
Keep the original message in the transcript, preserve the normal typing
window for unfinished messages and leave configured instructions in place.

### 2026-12-29 · Wrapped options in a fenced passage

A line break copied from a document can split an option. Within a closed
data fence, allow continuations of an unfinished line. Check the original
source for consecutive labels. Initials and an ordered sequence of Roman
numerals in the passage can precede parenthesized options. Use the same
parsed labels for the output constraint and consider digits across each
option when choosing calculation effort. Preserve the text, including line
breaks, in the message. Keep the one-line rule outside a fence. Ambiguous
boundaries can still require the regular work context.

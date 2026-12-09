# doug-0162: Built-in knowledge every agent may load

Status: accepted (2026-12-09). This instance's own; extends ADR 0021 (skills), docs/adr/doug-0068-agent-as-cli-session.md
and docs/adr/doug-0142-agent-instructions-clarity-and-architecture.md.

## Context

Some know-how is useful to every agent in every workspace, whatever its role: extracting data from the web is the
first case (when to read an API instead of a page, how to tell a 200 that holds no data from a good one, what to do on
a block, how to report coverage). Each workspace writing that guide as its own skill wastes time and drifts. But the
usual places for it all cost something:

- `system[0]` is capped (doug-0142) and names no tool; a 20 KB guide there would weigh on every run.
- The prompt has measured ceilings (a DM "oi", a CLI session's system and tools) with little room left.
- Seeded skill rows would show in every workspace's Skills, take a migration or a boot job, and change what
  `enabledSkills` and `jobSkills` return, which many tests and the CLI's skill folders rely on.

## Decision

Built-in knowledge lives in code, `packages/engine/src/default-knowledge/` (`DEFAULT_KNOWLEDGE`), and reaches the agent
by progressive disclosure only:

1. **`load_skill`** names it in a few words (`defaultKnowledgeHint`, at most 160 characters) and returns its guide when
   no skill of the agent has that slug; `read_skill_file` reads its files; `update_skill` refuses it (a workspace saves
   its own rules with `create_skill`). Only an agent with `load_skill` (scope `skills:read`) gets any of it.
2. **"# Available skills"** lists an entry only when the conversation's recent words (the trigger, the last six
   messages, a routine's block, a task's brief, the agent's instructions) call for it (`matches`, linear-time patterns),
   so an ordinary run's prompt doesn't change.
3. **Claude Code** gets each entry as a skill folder (`--plugin-dir`, `defaultKnowledgeCliSkills`) beside the agent's
   own skills, only when `load_skill` is among its tools; **other CLIs** (and resumed sessions) read one line in the
   turn, "# Built-in knowledge", when the turn's words call for it (`defaultKnowledgeTurnHint`).

A workspace skill of the same slug always takes its place: in `load_skill`, in the list and in the CLI's folders.
Nothing is stored: `enabledSkills` and `jobSkills` stay the workspace's skills alone.

The guides are written for this product: they defer to `# Conduct`, `# Security & data`, `# Approvals` and
`# Instinct mode`; secrets go through the Vault or a secret request; nothing is bought without approval; CAPTCHAs,
human checks and sign-ins are never automated or evaded but handed to a person (`browser_ask_person`) or reported;
files are delivered in the Drive. A test holds every entry to its limits and to these rules.

The first entry is `web-scraping`: the extraction ladder, reconnaissance, HTTP with a browser's TLS, validating by
content, the browser handing the session to HTTP, diagnosing blocks, a medallion pipeline for recurring collection,
and the coverage report before saying it's done.

## Consequences

- A new entry is a file in `default-knowledge/` and a line in `DEFAULT_KNOWLEDGE`; its triggers get tests with
  ordinary requests that must not match.
- An entry's text changes with a deploy, never per workspace; a workspace that wants it different installs its own
  skill under the same slug.
- The list block varies with the conversation when an entry matches, so its cache breaks on those runs only.

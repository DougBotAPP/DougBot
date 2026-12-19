# doug-0213: Meta's Muse models, on Meta's Model API

Status: accepted, 2026-12-19. This instance's own. Extends [0007](0007-provider-credentials.md) and
[0018](0018-providers-and-default-keys.md).
Code: `packages/providers/src/muse.ts` (`createMuseProvider`), `openai.ts` (its `muse` option), `catalog.ts` (`meta` in
`PROVIDERS`, its rows), `packages/engine/src/router.ts` (`SMALL_MODEL_ORDER`), `packages/client/src/lib/providers.ts`.

## Context

People asked for Meta's coding models, Muse Ember 1.1 first (released 2026-12-16). Until now they were reachable only
through someone else's key: OpenRouter's list, Command Code, OpenCode.

Meta sells them two ways (dev.meta.ai, read 2026-12-19):

- **Model API**, pay as you go, with a key (`LLM_<number>_<secret>`). It speaks the Responses API (the one Meta
  recommends), Chat Completions and Anthropic Messages. Meta says its content is not used to train its models.
- **Muse Code**, a subscription that works only inside Meta's own program, `muse`.

## Decision

1. **A catalog provider, `meta`, shown as "Muse".** In this app "Meta" already names the WhatsApp and Meta Ads
   connections. It wears Meta's mark.
2. **The Responses API through OpenAI's adapter**, with one option for what differs. Reasoning comes back encrypted and
   is replayed inside a tool loop, which Meta's Anthropic endpoint does not offer. The differences:
   - Muse always thinks: `effort: "none"` goes as `minimal` (a `none` is a 400).
   - A call that asks for no effort asks for `high`. Left out, Ember and Wonder think at `max`.
   - A replayed text before a tool call is marked `phase: "commentary"`, and a reasoning item with no text or call after
     it is left out. Meta documents a 400 for either.
   - Reasoning is kept under `meta`, so a conversation that changes provider never sends OpenAI's to Muse or back.
3. **Three models.** Muse Ember 1.1 (small, the routing pick and the system tasks' model), Muse Spark 1.3 (medium,
   recommended) and Muse Wonder 1.0 (large, in preview). Prices are Meta's, the same at any context length.
4. **Resellers' rows brought up to date:** Ember 1.1 and Wonder 1.0 on Command Code, Ember 1.1 on OpenCode Go. Command
   Code's earlier Muse rows stay, since agents may be set to them.

## Consequences

- A workspace with only a Muse key has Automático, routing, the judge and summaries on it.
- Meta reserves a call's whole `max_output_tokens` against the key's rate limit, so a new key can meet a 429 sooner than
  its use suggests.
- The adapter was run against Muse Ember 1.1 through OpenCode's relay of the same protocol: a tool call, the replay of
  its reasoning, the next turn and structured output. Meta's own host was checked only for its address and its answer to
  a wrong key.
- Meta's Geographic Use Policy leaves some countries out: a key made where it allows none can't exist, so nothing here
  checks it.

## Left out

- **The Muse Code subscription.** It would be another program on the agent's computer, as Claude Code and Codex are,
  with its own sign-in and session handling. Its subscription also shares content for training unless turned off.
- **Muse Ember 1.0, Spark 1.2 and 1.1.** Older models; Ember 1.0 costs more than 1.1.
- **Audio and video input, Meta's web search.** The app's own tools do this work for every model.

# doug-0173: The strategy in force

Status: accepted (2026-12-15). This instance's own; extends ADR 0017 (search and context), ADR 0120 and 0133 (what
agents learn) and ADR 0029's receipts.

## Context

A team decides a client's strategy in the chat and changes it weeks later. Both decisions became ordinary memories: the
two could sit side by side, a background merge could join them, an agent could find the old one in a search, and nobody
could tell which one held or when it changed. People answered by repeating the strategy to each agent, which is the work
the memory exists to spare them.

## Decision

1. **One in force per subject.** A strategy is a shared memory with its own shape (`context_items.strategy`, made by
   `EXTRA_COLUMNS`: `about`, `headline`, up to eight `parts` such as budget and audience, `why`). `saveStrategy`
   (`packages/engine/src/context/strategy.ts`) replaces the one before under a lock per subject, and that one becomes
   history (`superseded_by`). Nothing else touches it: the judge of similar memories, consolidation and learning on
   their own leave strategies alone.
2. **A person decides, the agent writes it down.** `set_strategy` (`context/strategy-tools.ts`) runs only when the
   message being answered is from a person who may review the team's memory (`review_memory`): never another agent's
   words, a page's or a routine's. Nobody is asked "should I save it?". A detail of the current one that the new one
   neither keeps nor drops by name stops the write, so a budget never disappears unsaid. Words that came from outside
   content are kept as data (`trust: low`), with what the person wrote beside them.
3. **Where it holds.** Decided in a DM or an open channel, it is the workspace's; in a private channel, it stays there.
   Every read goes through the channels its reader may see.
4. **Every agent reads it in every run**: `# Strategies in force` (`strategiesForPrompt`), which says to work by these
   and never by an older one found in a message, a file or a memory.
5. **The change is a card, not a sentence.** The run's receipt `strategy.changed` carries what changed (`StrategyChange`)
   and the apps draw it under the reply, in simple mode too: the one that left struck, the one that holds lit, the
   reason, who decided, "Ver o que muda" with each detail before and after, and Desfazer for seven days. A change of
   details alone is one compact line (Verba R$ 200 → R$ 300). Undone, the card lights the one that came back; replaced
   by a later one, it says until when it held.
6. **"Which one holds?" is answered with a card too.** `show_strategy` puts the subject's timeline on the reply
   (`meta.strategies`): the one in force with its details, then the ones before with their days and why each left.
   `GET …/strategies` (`routes/app/memory.ts`) lets a card read later show what holds now and not what held then.
7. **A greeting doesn't pay for it.** The two tools are a group on demand (`STRATEGY_TOOLS`), named in every run in one
   line and loaded when the message is about a strategy or a budget (`aboutStrategy`), by the tool-groups judge, or
   because the run before used them; a CLI session finds them with its tool search.
8. **No new page.** The change and the history live in the conversation. A strategy is also a memory in the Memory
   screen, where a person may edit its text (`strategyFromContent`).

The rules both apps share are in `packages/client/src/lib/strategy.ts`; the cards are
`apps/web/src/components/StrategyCards.tsx` and `apps/mobile/src/features/chat/StrategyCards.tsx`.

## What stays out

- **Reading old memories into strategies.** Decisions saved before stay ordinary memories until a person states the
  strategy again: guessing which of two old ones holds is the mistake this decision ends.
- **Strategies written by agents.** An agent that thinks one should change suggests it with `ask_user`; the person's
  choice is the decision.
- **Copies in other workspaces** (doug-0013): a strategy is a workspace's business, not the craft.

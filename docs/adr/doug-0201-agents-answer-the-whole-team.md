# doug-0201: Agents answer the whole team, and know who each person is

Status: accepted, 2026-12-17. This instance's own. Supersedes the audience of [0085](0085-workspace-roles.md) ("who can
talk to it"), "Atende outras pessoas" of [0059](0059-ai-accounts-belong-to-people.md) §5 for every agent but the right
hand, and "other agents can consult it" of [0034](0034-agents-consult-each-other.md).

## Context

Every agent kept a list of who it answered: everyone, some people and roles, or its owner alone. An owner of a company
asked the right hand for a piece of work, and the agent that does it turned the owner down: "it only answers some
people, and you aren't on the list".

The list was rarely a choice. Moving an agent onto a computer's plan narrowed it to its owner by itself, so an agent a
person had opened to everyone closed again the next time anyone changed what it thinks with, with no word about it. The
gate read the list alone: an owner or an administrator of the workspace off the list was refused like anyone else. And
what the person could do about it was open each agent's page, one by one, again after the next change.

What an agent was never told is what mattered: who the person speaking is. The right hand knew; the others read a name.

## Decision

1. **Anyone on the team talks to every agent.** `canTalkTo` is: the agent's owner, or a person whose roles hold
   `talk_to_agents` (ADR 0085), which every member has unless the workspace takes it from a role. It is the same rule
   for a mention, a direct message, a task, a routine, the router, an invitation and an agent consulting another, in
   every workspace and with nothing to set up: no list, mode or plan is read. `audienceSql` is the same rule in SQL.
2. **Changing what an agent thinks with never changes who it answers.** The plan's owner sees what others spend on it
   in Uso, and takes the plan back or keeps the account to themselves as before (ADR 0059 §3). The right hand alone
   keeps `planForOthers`: it is one agent for everybody, and whose plan answers whom is its own question (ADR 0137).
3. **What was private stays private.** `agents.audience_*` stays as it was stored and nothing writes it any more, but
   a personal workspace's new agents, still created `owner`. It is read by `keptFor` only: the inner workings of an
   agent (instructions, memory, routines: `seesAgentDetails`, `keysReach`, `routineSeer`) and the personal mailboxes
   its owner gave it (`personalUseCheck`). Talking to an agent opens neither, and since the addendum of 2026-12-18
   what is private never enters a run made for someone it was kept from.
4. **Every agent knows who is who.** `packages/engine/src/people-here.ts` writes "# Who is who" into every agent's
   prompt: each person with what they are (an owner is the boss; an administrator; the workspace's own role names; on
   the team, an employee), and each turn says who the agent is working for now. The people and their roles are the
   workspace's own (Configurações › Membros), so a person made an owner there is the boss to every agent on the next
   message. An agent never turns a person down for who they are: what needs a person's decision asks by itself
   (approvals, ADR 0015), and the tools check what the person may reach.
5. **Older apps keep working.** The API still carries `audience` (always everyone) and accepts one, changing nothing,
   so a phone app installed before this stops refusing people when its server updates.
6. **No screen speaks of it.** "Quem pode falar", "Atende outras pessoas", "Pedir acesso", "Deixar … falar com" and the
   sidebar's "agents that don't talk to me" are gone from the web, the desktop and the phone, with their words in every
   language. Who can edit an agent stays, and so does whose plan the right hand thinks with.

## Consequences

- A member of any role now reaches agents that were kept to one person, and their use is billed to the same plan or
  budget as before. Budgets, brakes, approvals, connector levels and mailbox rules are untouched.
- A workspace that wants someone not to call agents takes `talk_to_agents` from their role, once, for all agents.
- An action card made before this that asks to change who an agent answers is refused when approved, saying why.
- Held by `packages/engine/test/audience.test.ts` and `people-here.test.ts`, and on the screens by
  `apps/web/test/audience.test.tsx` and `packages/i18n/test/plain-computer-copy.test.ts`.

## Addendum 2026-12-18: the private workings never enter the work of who they were kept from

Point 3 kept the workings off the agent's page, but a teammate's run still loaded them: the owner's instructions and
the agent's memory were in its prompt, and only a line asking the model not to repeat them stood in between. Someone
patient enough could talk them out of it. Now the run doesn't have them.

**The rule.** `workingsOpenTo` (`audience.ts`; `workingsOpenSql` in SQL): the workings are open to the agent's owner, to
whom they weren't kept from (`keptFor`) and to who edits the agent (`editsAgent`: an administrator who manages it, "Quem
pode editar"). Also for an agent nobody owns, and for work with no person behind it, which is the agent's own (an
outside contact on a WhatsApp number keeps reaching the agent its owner set up to answer them). It is what the agent's
page would show that person. `packages/engine/src/workings.ts` says it for a run and for a tool call.

**What stays out** where they aren't open:

- The prompt, whole and compact (`answerCompact`): the instructions and the goal; `WORKINGS_WITHHELD` says so in their
  place, and has the agent ask for approval before anything that sends, publishes, pays or deletes, since its owner's
  limits aren't there to read. Its name, role and a Doug template's own text stay.
- Memory: what the agent keeps (`retrieveForRun`, `search_context`, `expand`, the tools that change a memory, its own
  past steps). The team's memory, and what it keeps about the very person asking, come in.
- Rules its owner gave (`rulesForRun`; the person's own hold), and skills the agent wrote from its owner's work. Team
  skills stay: every member sees them.
- A ronda someone else keeps on the agent (`openCommitments`), a computer mission's `get_context`, what `find_agent`
  says about an agent, and a voice call's instructions.

**Who is asked about: the one person behind the run, not everyone in the channel.** The person who asked, through other
agents too (`runAuthority`), else the creator of the routine. Asking about everyone who can read the channel would take
the owner's own agent away from them in any shared channel, and an owner who asks there chose to have the answer read
there, as with anything they write in it. What made this safe is that nobody else gets into that run:

- A message from someone the workings were kept from never joins a run another person asked for; it gets a run of its
  own (`messages.ts`, `mayJoin`, a quote of a sibling run), which has no workings.
- A CLI session keeps the system text it started with and all it read, so the lean context can't take anything back
  from one. In a shared conversation those runs keep a session of their own (`withheldConversation`), and the default
  session rules don't resume across the two either (`standingKey`).

**Consequences**

- An agent still stored as `owner`, often because moving it onto a plan once narrowed it (see Context), answers the
  teammates who can't edit it without its owner's instructions and memory: more generally than the day before. Nothing
  writes `audience_*` any more, so the way to open its workings to someone is "Quem pode editar".
- Known limits. What the owner's run wrote in a shared conversation is read by whoever reads it. Judges that only pick
  among choices (the router, the model and tools of a run) still read the instructions; none of their words reach a
  person.
- Held by `packages/engine/test/private-workings.test.ts` and `cli-session-workings.test.ts`.

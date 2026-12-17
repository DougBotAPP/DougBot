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
   its owner gave it (`personalUseCheck`). Talking to an agent opens neither.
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

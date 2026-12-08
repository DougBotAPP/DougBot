# doug-0002: the number's agent answers its WhatsApp conversations

Status: accepted. This instance's own (see doug-0001 for the numbers themselves).

## Context

A WhatsApp number can name one of the workspace's agents (doug-0001). People want that agent to answer the
number's conversations, on some numbers and not on others, and to step aside when a person takes one. Whoever
writes to the number is outside the workspace, and a number that behaves like a machine gets banned.

## Decision

**One switch per number, one per conversation.** `whatsapp_accounts.agent_on` turns the chosen agent on for the
number (`manage_connectors`). In a conversation, any of the number's people turns it off (`whatsapp_chats.agent_off`)
or gives the conversation back to it.

**It only answers.** A message from outside queues job `whatsapp.agent_reply` 8 to 13 seconds later. The job
answers only if that message is still the conversation's latest, so several messages in a row get one answer, and
nothing is ever sent to someone who didn't write. Never a group (until doug-0007: only when called), never a message WhatsApp kept from more than ten
minutes ago.

**A person comes first.** When a person writes in a conversation, in the app or on the phone itself
(`whatsapp_chats.person_at`), the agent says nothing there for an hour. Before anything is sent the conversation
is read again: a person who answered meanwhile, or a new message, stops that answer.

**It hands over.** The model answers with one of three actions: `reply`, `wait` (nothing to answer) or `handoff`.
A handoff marks the conversation (`needs_person`, with the agent's one-line note) and the agent stays out until a
person gives it back. The same happens when its AI account doesn't answer after the job's retries, and past 40
answers a day in one conversation or 500 on one number (two machines answering each other stop there).

**No tools.** What the agent reads is outside text. It gets the agent's instructions, the number's own
instructions and the latest 30 messages (inside `untrustedBlock`), and returns text. It can't open a file, call a
connector or act anywhere, so the most a message can make it do is write another message. This is a model call of
its own, not an agent run: an agent run carries the agent's tools and scopes, which nobody outside the workspace
should be able to reach.

**It thinks with the agent's own AI account.** An agent on an API model answers through the Model Gateway
(budget and usage as any call of that agent). An agent on a Claude or ChatGPT plan answers on its computer through
`brain.route` (every tool off, nothing of its folder loaded), recorded on the plan. `brain.route` gains an
optional `model` so Claude answers with the model the agent uses; a runner that doesn't know the field answers
with its smallest. A plan busy with the agent's other work answers `busy` and the job tries again.

**Like a person on a phone.** Before answering, the messages are marked read; each message is preceded by
"typing…" for a time that grows with its length (1.5 to 7 s); at most three short messages.

## Consequences

- An answer takes 10 to 40 seconds. That is the point.
- The agent can't see pictures or hear audio: it asks for words or hands over. (Superseded: voice messages are heard
  since the 2026-11-15 addendum of doug-0004, and pictures, stickers, videos and documents are understood since
  doug-0034.)
- A workspace that wants the agent to act for a customer (book, look something up) doesn't get it here. That would
  mean tools reachable from outside text, and needs its own decision.
- The columns are added at boot (`EXTRA_COLUMNS`), outside the numbered migrations, as the tables were.

## Addendum 2026-11-14: who thinks, how it talks, one person's two addresses

- **Who thinks is the agent's own AI, chosen where the number is set up.** The number's settings show the agent's AI
  with the app's own picker (account, model, effort) and can make an agent for the number on the spot: an ordinary
  agent with the role "WhatsApp". There is no second place where a model is stored: an agent made for WhatsApp is
  how a number gets an AI of its own. `brain.route` takes the agent's effort and up to two minutes, and an agent on
  Automático answers with the middle model of its key's line (there is no run to choose one for).
- **How it talks is the number's** (`whatsapp_accounts.agent_wait_seconds`, `agent_pace`, `agent_messages`,
  `agent_quiet_minutes`): the wait before it reads a conversation (3 s at least: an answer that comes back at once
  is what a machine does), how fast it types, one message or up to three, and how long it stays quiet after a
  person wrote.
- **One person, two addresses.** WhatsApp names a person by their number or by a hidden id (`@lid`), and what the
  phone sends may use the other one. A conversation is found by both (`whatsappChatFor`, `whatsapp_chats.lid`), kept
  under the number once it is told, and two rows that turn out to be the same person become one.

## Addendum 2026-11-20: never without an AI while one can answer

The agent's own AI comes first, as above; when it can't answer (its computer away, its CLI off, a Gemini plan on an
older runner, a model with no key), the person's stand-in accounts answer in their one order, then the workspace's API
key, through the Model Gateway. Only with none of them does the conversation go to its people, saying why, as before.
The order and what each step checks are in ADR doug-0003, addendum 2026-11-20, item 8. The hidden `brain_fallback`
switch is no longer read here. After the key, where the workspace turned it on, the house AI answers last
(docs/adr/doug-0047-house-ai.md).

## Addendum 2026-12-08: a busy plan is no reason to wait

The agent's own plan answering `busy` (its sign-in has a process open: a turn, or the one kept after it) used to make
the job wait and try again, three times in about three minutes, and then hand the conversation to its people. An agent
that works all day, as the right hand does, keeps its sign-in busy all day: every call on its number ended in a
handoff, and the conversation stayed with nobody. Now `busy` goes on down the same line as any other miss: the
person's stand-in accounts, the workspace's key, the house AI. Only when none of them answers is the answer
`WhatsAppAgentBusy` and tried again later (`thinkOnceTracked` in `packages/engine/src/whatsapp/agent.ts`).

On a Claude sign-in several agents share (system mode), the computer no longer answers `busy` at all. That sign-in
already runs its agents' CLIs side by side, safe because its refreshes were validated as shareable or because each CLI
starts only after a refresh under way, and the route starts the same way (`routeWithPlan` in
`apps/server/runner/brain-route.ts`). The one-process-per-sign-in rule stays for an agent's own sign-in, where two CLIs
would race on its refresh token.

## Addendum 2026-12-08: a failure never hands the conversation over, and a person is told once

An AI that couldn't answer (every try of the job failed, or the answer came back empty twice) used to hand the
conversation to its people for good: `needs_person` set, the agent silent there until someone gave it back by hand,
and nobody told unless a routine watched `whatsapp.needs_person`. A provider's bad minute became a conversation that
stayed with nobody.

Now a failure is not a handoff. The job's last try queues one more, `WHATSAPP_AGENT_LATE_MS` (5 minutes) later and
inside a group call's 30 minutes, keyed by the message so it is queued once. The conversation stays the agent's
throughout: the contact's next message is answered as ever. Why it failed is kept in `agent_note` for whoever looks.
Only when that later try fails too are the number's people told. Handoffs the agent chooses (`handoff`), the daily
limit (`limit`) and the group's data guard (`dlp`) still leave the conversation to a person, as before, and now tell
them too.

The notice is one notification per conversation, `whatsapp_needs_person`: waiting, the agent as actor, its
`latest.reason` `handoff` or `failed`. It goes to the number's people, else to who manages connectors, in the inbox,
on the phone and as a push, and it opens the conversation. Inbox rows of a handoff carry "Devolver ao agente". It
settles itself when a person answers there (`personWrote` in `whatsapp/conversations.ts`), when the conversation is
given back (`setWhatsAppChatAgent`), or when the agent answers. The routine event `whatsapp.needs_person` still fires
on a handoff for whatever routine watches it, but no routine is needed to hear of one.

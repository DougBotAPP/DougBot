# doug-0043: talking with the Doug on a WhatsApp number

Status: accepted. This instance's own (see doug-0001 for the numbers, doug-0004 for the member's bridge, doug-0030 for
the Doug).

## Context

A workspace connects a WhatsApp number to talk with its clients. The people of the team carry WhatsApp in their
pocket too, and the owner wants them to reach the Doug (the workspace's right hand, ADR 0137) there, as they would in
the app, with one choice: "Falar com o Doug por este número? Sim / Não".

Most of it already existed. A contact marked as a member of the workspace (doug-0004, addendum 2026-11-15) has their
WhatsApp messages posted as theirs into their own conversation with the number's agent, which answers there with all
it has (its tools, approvals and memory, under that person's rights), and its words go back to WhatsApp
(`relayToMember`, `mirrorAgentReply`). Anyone else gets the number's own WhatsApp answer, which has no tools.

So the member's side already has the app's capabilities, but only with the number's agent. To reach the Doug one had
to make the Doug the number's agent, which also put the Doug in front of every client, or leave the number with no
agent, which relayed nothing.

## Decision

**A number has a switch of its own for the team** (`whatsapp_accounts.team_doug`, added at boot by `EXTRA_COLUMNS`),
apart from who answers everyone else. With it on, a conversation whose contact is marked as a member, never a group,
is the Doug's (`teamDougHere` in `whatsapp/accounts.ts`):

- a new message there queues the answer job even when the number has no agent or it is off (`someoneAnswers` in
  `inbound.ts`);
- the job relays it to the member's conversation with the Doug, not with the number's agent (`answerWhatsAppChat`,
  `relayToMember`'s answerer);
- the Doug's words in that conversation go back to WhatsApp while the member is writing from there, and no other
  agent's do (`mirrorAgentReply` checks the conversation's answerer);
- turning the Doug off in one conversation, or a person answering from the phone, quiets it as it quiets the number's
  agent (`whatsappAgentState`).

The smallest safe step is to reuse the bridge rather than give WhatsApp's own answer tools: the member's message is a
message of theirs in the app, so the Doug runs there with the same tools, approvals and rights, and nothing from
WhatsApp reaches an action that wouldn't from the app. An approval the Doug asks for is the app's card in that
conversation; on WhatsApp the person reads a plain line that it waits in the app (`cardLine` in
`whatsapp/contacts.ts`), never the card's own text: an approval, a key asked for (never typed on WhatsApp), and the
card to connect an app (doug-0039), which says whether they connect it or someone on the team was asked. A note for
the agent or any other card sends nothing there.

**Each message is asked once.** A relayed message carries the WhatsApp messages it brought (`meta.whatsapp.relayed`):
a second message while the Doug still works on the first brings only itself, so it reaches the run in progress as a
new message, or starts a second run beside it as any message in the app does (doug-0038), and the first is never
asked twice. Each answer goes back once (one `message.posted` per message), as long as the person's latest message in
the conversation came from WhatsApp.

**A member who left is no member.** A contact marked as someone no longer in the workspace (or whose account is
blocked) is answered by the number's own rule, never relayed into the app.

**Clients are untouched.** A contact not marked as a member keeps the number's rule: its agent's WhatsApp answer, with
no tools, or only people. The switch changes nothing for them.

**Who is a member stays a person's mark.** Members have no phone number on their account, so the contact is marked as
the team in its conversation, as before (only that member or someone who manages members may say so: it lets that
phone speak as them). The question's hint says to do it.

**The choice.** Under a connected number, whoever manages it (`manage_connectors`) sees "Falar com o Doug por este
número?" with Sim and Não, sent at once (`PATCH …/whatsapp/accounts/{id}` with `teamDoug`) and left there to turn it
off. On the phone, a switch at the top of the number's settings, saved with the rest. Refused with
`whatsapp.no_doug` in a workspace whose Doug is archived. An older server sends no `teamDoug` and the apps don't ask.

## Consequences

- One person, one conversation with the Doug: what they asked from WhatsApp is in the app, and the answers go back
  where they wrote last (two hours, `WHATSAPP_MIRROR_MS`).
- The Doug's runs from WhatsApp count as the person's own in the app (budget, usage, audit), as any message of theirs.
- A number with the Doug on for the team and the Doug as its agent behaves as before for members.

## Addendum 2026-12-08: who you are and the rules, by talking

Linking a phone to a member and changing how the agent behaves on WhatsApp were only screens. The workspace's people
now do both in a conversation: in the app with the Doug, on WhatsApp in their own conversation with the number (a
linked member reaches the Doug there, as above) or in a team group whose autopilot takes the team's members
(doug-0161). Every change runs as the person behind the run; a run with nobody behind it (a routine, a client in a
group) changes nothing.

**Linking yourself takes a code** (`packages/engine/src/whatsapp/link-me.ts`). `whatsapp_link_me` gives the person a
one-use code (`DOUG-XXXXXX`, 15 minutes, a row in `verifications`, a new code replacing their older one) and the
numbers to send it to. The code sent from their phone in a one-to-one conversation with the number marks that
contact as them (`member_user_id`), audited as `whatsapp.contact_set` with `by: "code"`, and is answered on WhatsApp;
nobody else answers that message. It needs no approval: the code proves the app's session and the phone's number at
once, which the screen's mark does not.

**Or the Doug asks** (`packages/engine/src/whatsapp/ask-member.ts`). The first time a contact nobody marked writes to
a number one to one, and the name its WhatsApp shows is one of the number's people (the whole name, else a first name
only one of them has: `memberNamedLike`), the Doug asks that person in their conversation with it in the app: "the
WhatsApp "Bruno" (+55…) just wrote to the number Comercial. Is it yours?", with Sim and Não (`block_actions`
`whatsapp_is_me`/`whatsapp_not_me`, one choice, only that person presses). Sim marks the contact as them through
`setWhatsAppContact`'s own rule and then says "Pronto" on WhatsApp (job `whatsapp.link_confirm`). The question goes
to the app, never to WhatsApp: a "sim" typed on the phone would let anyone with the same name speak as them, while
here WhatsApp proves the number and the app proves the person. Each conversation is asked about once (job
`whatsapp.ask_member`, keyed by it), whatever the answer; a person who already has a WhatsApp on that number is not
asked about another.

**Linking someone else is sensitive.** `whatsapp_contact_member` marks a conversation as a member (or as no one)
through `setWhatsAppContact`, with its rule (that member or who manages members), and asks a person in the app first,
since it lets that phone speak as someone.

**The rules.** `whatsapp_number_rules` reads and changes a number's instructions, agent on or off, auto or suggest,
the Doug for the team and the quiet minutes after a person writes (`updateWhatsAppAccount`); `whatsapp_group_rules`
reads and changes a group's autopilot, trigger, who may call it, allowed actions and instructions
(`setWhatsAppGroupConfig`). Both keep the services' own check (`manage_connectors`), so a member who could not change
them on the screen cannot by talking either; with nothing to change they only read.

## Addendum 2026-12-08: on the web, the choice is among the number's settings

The question stood over the conversations of a connected number, with Sim and Não, on every visit: one more line
between a person and what they came to read, for a choice made once. On the web it is now a switch among the number's
settings ("Configurar número", `NumberDialog`), "Falar com o Doug por este número", saved with the rest as on the
phone (`PATCH …/whatsapp/accounts/{id}` with `teamDoug`, sent only when it changed). Who may change it and what it
does are as before, and an older server that sends no `teamDoug` shows no switch.

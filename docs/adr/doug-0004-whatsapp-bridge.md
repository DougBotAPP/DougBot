# doug-0004: the number's own AI, and one person on both sides

Status: accepted. This instance's own (see doug-0001 for the numbers, doug-0002 for the agent answering them).

## Context

A number names one of the workspace's agents, and that agent answers there with its own AI (doug-0002 addendum).
Two things were missing.

- People want the agent on WhatsApp to be the agent they work with (its instructions, what it remembers, its skills)
  while WhatsApp thinks with another AI: a cheaper or faster model for many short conversations, or a plan, without
  changing what the agent thinks with in the workspace.
- The agent in the workspace knew nothing of WhatsApp. Asked "did the client write?", it offered to connect WhatsApp
  through a connector, though the number was already connected here and the same agent was answering it. Someone who
  works on both sides is one person: what happens on the phone is what they know at their desk.

## Decision

**The number may think with an AI of its own** (`whatsapp_accounts.brain`, `whatsapp/brain.ts`). `{ brain, model,
account, effort }`: an API model through the Model Gateway, or a Claude or ChatGPT plan on the agent's computer
through `brain.route`, the two ways `ask` reaches. Null: the agent's own AI, as before. The agent stays who answers:
its name, instructions, memory and skills, and its budget and usage (every answer is recorded under the agent). It is
the agent with another brain (`whatsappThinker`), not a second agent.

- Chosen in the number's settings with the app's own model picker, pointed at the number instead of the agent
  (`BrainTarget` in `ModelPicker.tsx`). "A IA do próprio agente" changes the agent everywhere, as before; "Uma IA só
  deste número" starts as a copy of the agent's and changes only the number.
- Who may choose: whoever manages the number (`manage_connectors`) and may choose the agent's AI (an admin or its
  owner). Only what the agent's computer offers and the accounts its own picker lists. Audited as
  `whatsapp.brain_changed`. Another agent for the number clears it: it was chosen among that agent's accounts.
- A plan account the agent doesn't think with elsewhere may not be lent to it on a computer in system mode: the
  answer then fails like any other (the job's retries, then a handoff naming why).

**WhatsApp answers with what the agent knows.** Besides its instructions and the number's, each answer reads the
organization's context, the team's memory, the agent's memory found for the latest messages (`retrieveForRun` with no
conversation of the workspace: only what came from public channels or the agent's own notes, never a DM's), and its
skills: every name and description, and the text of the ones that fit 12,000 characters (all of them when they fit,
else those whose words the conversation shares; there is no `load_skill` without tools). The rules gain: what is
internal (other customers, the team's discussions, people's private matters, costs, keys) never goes to the contact.
Still no tools on WhatsApp (doug-0002): outside text reaches no action.

**The agent in the workspace reads the numbers** (`whatsapp/tools.ts`): `whatsapp_conversations` (the latest, those
waiting for a person first), `whatsapp_read` (one conversation, who wrote each message: them, the agent, a teammate in
the app or on the phone) and `whatsapp_search` (words across them). Every word from WhatsApp comes inside
`untrustedBlock`. Which numbers: the ones it answers itself, and those the person behind the run is on (`people`):
never more than that person reads in the app. A routine's run reads too. Their descriptions say the numbers are
connected here, so no agent offers a connector for them.

**It writes only with a person's approval** (`whatsapp_send`, `sensitive`, run policy `elsewhere`): a text, as the
number, into a conversation that already exists (a new contact only since the addendum of 2026-11-24), stored as the
agent's message, so the number's agent reads it as its own and the day's caps count it. A routine's too, on its own terms (addendum of
2026-12-23).

## Consequences

- One agent, one memory, two places. What the agent learns in the workspace reaches WhatsApp through memory; what
  happens on WhatsApp reaches the workspace when asked, by reading it. WhatsApp text is not written into memory by
  itself: outside text that became memory would become instructions.
- Each WhatsApp answer reads more (up to about 30,000 characters of knowledge): a cheap model on the number pays for it.
- The column is added at boot (`EXTRA_COLUMNS`), outside the numbered migrations, as the tables were.

## Addendum 2026-11-15: Gemini plans answer too

A number (or its agent) may answer with a Gemini account (`antigravity`), through `brain.route` like the other plans.
On the computer it is `agy -p` in a home made for that one answer and removed after (a copy of the account's sign-in
and settings, no MCP server, an agent with `tools: []`) in an empty folder, under `--sandbox`: outside text reaches no
tool, as with Claude and Codex. `agy` has no schema flag, so the shape is asked for in words and the JSON is read from
the answer's text; `model` is the slug the plan lists (`gemini-4-hydrogen-medium`). Google's refresh answers carry no
new refresh token, so the copy signs nothing out and runs beside the agent's own turns on that account (no `busy`).
Runners from `GEMINI_ROUTE_PROTOCOL` (63) on; an older one, or no Gemini account, hands the conversation to a person
saying why. Linux computers only, as Gemini turns are (ADR 0143).

## Addendum 2026-11-15: who the contact is

The number's agent is one person who knows the whole operation; what it says depends on who asks
(`whatsapp/contacts.ts`, `whatsapp_chats.member_user_id` and `portal_client`, set in the conversation's header):

- **A member of the workspace.** Their WhatsApp messages go to their own conversation with the number's agent, posted as
  theirs (`relayToMember`, `meta.whatsapp`), and the agent answers there with everything it has: its tools, under that
  person's rights, the same as if they had written in the app. What the agent says in that conversation goes back to
  WhatsApp while the person's latest message there came from WhatsApp in the last two hours (`mirrorAgentReply`, from the
  `message.posted` job); written in the app, the answers stay in the app. Only that member, or someone who manages
  members, links a contact to them: it lets that phone speak as them.
- **A client of the approval portal.** Each answer reads that client's own work (title, kind, stage, production day),
  read by code from the workspace's tasks (`clientWorkFor`), never anyone else's, and never who works on it.
- **Anyone else.** As before: no tools, nothing internal.

Audited as `whatsapp.contact_set`. A plan's answer for a client still fits `ROUTE_LIMITS.prompt` (`fitWhatsAppPrompt`).

## Addendum 2026-11-15: voice messages heard

Before the number's agent reads a conversation, the contact's voice messages since the number last wrote (five at most,
ten minutes each at most) are fetched through the gateway and put into words by the server's speech engines, the same
that hear the app's (ADR 0100). The words become the message's body (`whatsapp/transcribe.ts`): the agent reads
"[audio] …", a member's conversation gets "(áudio) …", and the app shows them under the recording. With no engine, or
one that fails, a recording stays "[audio]", a file the agent asks to have in writing.

## Addendum 2026-11-15: the agent's voice notes

The number's agent speaks now and then, in a voice the number picks among the server's (`whatsapp_accounts.agent_voice`,
ElevenLabs with the key that already hears voice messages; `agent_voice_notes` turns it off). When is code
(`whatsapp/voice-notes.ts`): a voice message gets a voice note back, and the agent may ask for one on its own
(`"voice": true` in its answer) at most once in its last four messages here. Never long (600 characters), never anything
to copy or click (a link, an e-mail, a long number, a list, code): that is written. The recording goes as WhatsApp's
own voice note (the gateway's waveform), stored as the agent's audio message with its words as the body. A member who
asked by voice gets a short, sayable answer from their conversation back the same way. A voice that fails is written.

## Addendum 2026-11-17: a number's settings on the phone, and instructions changed by voice

The phone gets the number's settings that until now lived only on the web's dialog, for whoever manages the number
(`manage_connectors`): who answers (an agent, or only people) and whether it answers now, how it answers (wait, typing
speed, messages per answer, pause after a person, voice notes), its instructions, and what thinks there (the agent's
own AI, or one just for the number: an API model, or a Claude, ChatGPT or Gemini plan with its account, model and
effort, through the same `…/brain` routes). The number's people and its QR connection stay on the web. A number's AI
has no context window of its own: it reads the latest 40 messages of a conversation plus what the agent knows, so the
setting shown there is the agent's, opened on the agent's own screen.

Under the instructions, a person says or writes what changes. `POST …/whatsapp/accounts/{id}/instructions/draft`
(`whatsapp/instructions.ts`) takes the typed words and a recording (at most 5 minutes and 7 MB, under the 8 MiB every
body is capped at), puts the recording into words with the server's speech engines (ADR 0100), and asks the AI that
answers on the number (`thinkOnce`, the same call as its answers, with no tool: its plan through `brain.route` or its
API model through the Model Gateway, usage recorded as the agent's) to rewrite the whole Markdown with the direction.
Nothing is saved: the draft replaces the text in the settings, with Undo, and the person reads it and saves it as any
other change, so a misheard word never reaches a customer unread. Refusals: no agent (`whatsapp.no_agent`), a
recording on a server that hears none (`whatsapp.voice_off`), nothing heard (`whatsapp.unheard`), the plan's account
busy (`whatsapp.ai_busy`); at most 20 drafts an hour per person.

## Addendum 2026-11-20: the number's AI has stand-ins too

The number's own AI, when it has one, is step (a) of the order in ADR doug-0003, addendum 2026-11-20, item 8: the agent
still answers (its name, instructions, memory, skills, budget), and if the number's AI can't think now, the stand-in
accounts of the person whose AI it is (the owner of its account) answer in their order, then the workspace's API key. A
model's long prompt reaches a plan standing in for it in the bounded form a plan's route takes (`routePrompt`).

## Addendum 2026-11-24: an agent starts a conversation by phone number

"Never a new contact" kept agents from what a person on the number already does in the app (`POST …/messages` with
`phone`), and sent them asking how. `whatsapp_send` now takes `phone` (with its country code) in place of
`conversation`, and `number` (label or id) when the run sees more than one: a number it already talks to goes into
that conversation; one it never did is started with a text (a file only after it, into the conversation the text
made). Starting one spends the same count the app's own does, 20 a day per number (`whatsapp.new_chats_limit`,
doug-0001), so the ban risk stays where doug-0001 put it whoever writes first; a server that gives the tools no count
(`WhatsAppToolDeps.mayStartChat`) starts none. Each send is still one approval card a person decides, and never a
routine's. Only the numbers in `WHATSAPP_AGENT_NEW_CHATS_FROM` (digits, comma-separated) start one: unset, none
does, and a number the agent may not see stays out of reach even when listed. A number written `number=handle`
starts one only for that agent (by its current @handle), so a number shared by a person with several agents still
writes first for one of them alone.

## Addendum 2026-12-09: directions told in a chat go into the number's instructions

A person tells the agent, in its conversation in the app, how to act on WhatsApp ("quando perguntarem preço, diga
que é a partir de 200"). Before this, the agent kept it at most in its memory: the number's instructions, the
direcionamento the WhatsApp page shows and the agent follows there, stayed as they were, and `whatsapp_number_rules`
took only the whole text, which a model rewrites at the risk of dropping what was there. Its tools are a group loaded
on demand, so a message like that often didn't even list them.

- Every agent that answers a number reads, in its own block, which numbers it answers and that a direction for them is
  saved at once, summarized in the person's language, without asking first (`whatsappDirectionLine`,
  `packages/engine/src/whatsapp/direction-line.ts`, in `buildRunContext` for runs with tools, never a routine's).
- `whatsapp_number_rules` takes `direction`: the number's AI merges it into the instructions exactly as the page's
  "new direction" does (`mergeWhatsAppDirection` in `whatsapp/instructions.ts`, shared with `draftWhatsAppInstructions`:
  what is still true kept, what it contradicts removed, nothing invented) and it is saved through
  `updateWhatsAppAccount`. Who may change the number is checked before the AI is asked (`manage_connectors`).
  `instructions` still replaces the whole text. The server wires the AIs as the tool's `minds`; without them the agent
  is told to send the whole text.
- A task for now (send this message, read that conversation) stays a task, not a direction.

## Addendum 2026-12-16: a natural voice, and picking one anywhere

The voice of a number that picked none was ElevenLabs' Adam, an American voice, on Multilingual v2: in Portuguese it
sounded like a machine. Changing it was only on the web, in a list of every voice of the account described in English,
and a server whose voice Doug Wallet pays had that one voice alone.

- **The default is Brazilian and goes with the agent's name**: a woman's for a feminine one, else a man's
  (`VoiceOut.defaultVoice`, `isFeminineName` in `@dougbot/i18n/names`, the rule the apps' sentences already used). Our
  seven recommended voices (`RECOMMENDED_VOICES`) are from ElevenLabs' public library, at its plain price, made by
  people talking rather than announcing. An account without them speaks in a Portuguese voice of its own list, never a
  person's cloned voice nor one that costs more, and only then in the premade ones.
- **The model is v4**, at Multilingual v2's price. An account or a voice it refuses (400, 403, 422) is said once more on
  Multilingual v2. A number that picked its voice keeps it, on the new model.
- **Picking one**: the web's settings and the phone's list the recommended first, then the account's own, Portuguese
  and the rest, in the reader's words, with a sample; or by telling an agent ("muda a sua voz no WhatsApp"),
  `voice` and `voiceNotes` of `whatsapp_number_rules`, by name, by gender or back to the default.

## Addendum 2026-12-16 (2): whose a cloned voice is

The ElevenLabs key is the installation's, and the list it gives has the people cloned in that account. Whoever could
set up a number in any workspace of the server saw them, heard them and could answer a client in them.

- **The account's own voices (`group` `own`: cloned, designed, owned) are for the workspaces the installation's owner
  owns** (`pinnedOwner`, as the installation's other settings), and for the only workspace of a server that has one.
  Every other workspace has the recommended voices and the provider's library. One rule for every installation, with
  nothing to switch on: `packages/engine/src/whatsapp/voices.ts`.
- **It holds wherever a voice is named**: the list and the samples, the number's settings on every app and by talking,
  a person's words sent as a voice note, and the note itself as it is spoken, so a number that had one before, or that
  the owner left, answers in the usual voice that goes with its agent's name.
- **A voice nobody can tell about is refused** outside the owner's workspaces (the list didn't come, an id it doesn't
  have). The last list the provider gave is kept through a failure, so a number keeps its voice then.
- A server whose voice Doug Wallet pays never had them: its relay speaks only in the recommended ones (doug-0135).

## Addendum 2026-12-20: a person asks, the agent writes first, from any number

`WHATSAPP_AGENT_NEW_CHATS_FROM` (addendum 2026-11-24) let an agent start a conversation only from numbers listed on the
server. No screen showed it and no server had it filled in, so every "ask this shop if they have it" ended in a refusal
the person could do nothing about. The variable is gone.

- **Any number the run sees starts one**, in every workspace and installation, when someone asked: the run works for a
  person, or sends the one-off task a person set up (doug-0153). A run nobody is behind (a ronda, a recurring routine)
  writes only into conversations a number already has.
- **Each number has its switch**, `whatsapp_accounts.agents_start_chats`, on by default: in the number's settings on the
  web and the phone, `agentsStartChats` of `PATCH …/whatsapp/accounts/{id}` and of `whatsapp_number_rules`. Off, the
  agent says where to turn it on.
- What guards the number stays: at most 20 new conversations a day each, the app's own count, and the approval card for
  an agent whose Approvals ask.

## Addendum 2026-12-23: a routine sends too, with a card

"Never a routine's" left a routine that had to tell a client something (a shop's webhook, a new order) with no way to
do it: the tool was missing, WhatsApp read as "not connected" although the number was, and the agent tried another way
(a browser, another service, a colleague that lost the tool too). It amends that rule and the addendum of 2026-12-20's
"a run nobody is behind writes only into conversations a number already has".

- **The same tools as in a conversation**, on the numbers the agent answers and those its creator is on while they are
  a member (`viewerOf` in `whatsapp/tools.ts`), never any other number of the workspace.
- **Every send asks a person**, with the card where the routine reports, even when the agent never asks: what started
  the run was written outside (`isRoutineSend` in `tools/run-policy.ts`). "Sempre nesta tarefa que se repete" on the card
  keeps it for that routine alone (`routines.own_actions`, ADR 0053 §2). Nobody lists it ahead when the routine is set
  up (`routine.action_on_card`): the yes is given to a message a person read. The right hand's own routines at "never"
  still send alone (ADR 9005 §7), only on the numbers it answers itself.
- **Writing first to a number is one yes each time**, never "always": the number may come from what the run read.
- **A teammate the routine asks or hands the send to** keeps its own numbers and asks on a card too, with no more: the
  routine's "always" isn't theirs.
- **A send that can't go is said at once** (number disconnected, not theirs), before any card, with what to do: tell the
  people, not pass it on nor try another way. The run reads the same up front (`whatsapp/routine-line.ts`).
- **The connector list says "connected" for the workspace's own numbers** (state `own_numbers`), so no agent offers to
  connect WhatsApp, or opens it in a browser, because the number isn't its own.
- **WhatsApp notices off also quiet the digests** (the right hand's cards that arrive by themselves and the ronda's
  changes): only a conversation handed to a person counts, unless the ronda was told which numbers to watch.

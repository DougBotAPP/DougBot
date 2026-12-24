# doug-0046: The conversation without the technique

Status: accepted. This instance's own. 2026-11-20. Builds on ADR 0010 (a reply shows whole), the person's
`showActivity` switch ("Mostrar o que os agentes fizeram em cada resposta") and `simpleScreens` (one choice for how
agents talk and what the screens show), and on the working bar's step line that opens the reply's steps.

## Context

The people this instance is for run small and medium companies and agencies, most of them with no technical
background. In a conversation with an agent they saw its technical work: the working line said what it touched
("Mexendo nos arquivos do PC · refresh.ts…", "Usando o navegador · console.example.com…") or quoted the brain's own
words for a call, which are often a command; the web offered "Ver código" over the bar while code ran; the phone's step
lines kept "Rodou 12 linhas de python" and what a call got and gave even on simple screens; and with the switch off a
reply's steps were gone with no way to look at them, while a run that stopped showed its whole tool block.

## Decision

**While an agent works, one line in lay words.** On simple screens the step is the verb alone (`waitStep`/`barStep`
with `simple`): no file, address, tool name or the brain's own words, and a command's name reads as "rodando um
comando". "Ver código" over the bar is for technical screens only; the steps stay one click away on the bar's step.

**After, the answer.** How a reply shows the work behind it is one shared rule, `replyWork` in
`packages/client/src/lib/reply-details.ts`, the same on the web and the phone:

- `shown`: a person who turned the switch on sees the steps under the reply, as before;
- `folded`: otherwise a quiet "Ver detalhes" under the reply (`WorkDetails`, web and phone), closed by default, opens
  the same steps, already open, and the screens' trails (where it browsed, its desktop); a run that stopped folds the
  same way;
- `none`: nothing worth a link (no call, or a lone quick read that only fed the answer, `quietLine`).

On simple screens what opens names no tool and shows nothing a call ran, got or gave: the call in words
(`toolPhrase`), its time and why it failed.

**One quiet line under a reply, never two.** A reply can also carry what its run delivered, the proof line of
docs/adr/doug-0040-proof-on-delivery.md. With the work folded, "Ver detalhes" ends that same line, after the proof, in
the proof's own type and tone (`WorkDetails`' `lead`, web and phone): the proof is for the person and stays in sight,
the steps are one click behind it, and neither outranks the other. With nothing delivered the line is the toggle alone;
with the switch on the proof keeps its own line and the steps show under it as before.

**Each run its own details.** With two runs in one conversation (docs/adr/doug-0038-parallel-work.md) each reply folds
the work of its own run (`agentRunId`), and a stopped run folds on its own row; the working bar names a step only for a
lone agent, in lay words.

**What is for the person never folds**: approval cards, files it delivered, live blocks and polls, its questions and
secret requests, the messages it read on the way ("Leu seu recado"), the agents it asked and what the team already did
(`TeamChecks`).

## Consequences

- The switch keeps its meaning (steps under every reply) and becomes the "advanced" view; nothing is lost for the
  technical screens.
- The connect card of docs/adr/doug-0039-connect-and-continue.md names an app; with no name (a server added by its
  address) simple screens say "Conectar um app" instead of "servidor MCP".
- One more quiet line under replies that called tools, shared with the proof when there is one. It is the house link's muted form, under the words, as every
  toggle like it.
- The agents' prompts and the approval policy are out of this decision.

## Addendum 2026-11-27: a card for long work, one quiet line for a quick reply

The owner picked, from mockups of four ways to draw an agent's reply, two looks chosen by the work itself: a card for
long work and a single quiet line for quick replies. "Ver detalhes" goes away; the header keeps the agent's name, role
and time, and reactions, reply and the "…" menu stay as they were.

**The rule** is `replyLook` in `packages/client/src/lib/reply-details.ts`, shared by the web and the phone and decided
only from what the apps already hold:

- `card` when the reply anchors background work (`message.longWork`, what the line read as "Em segundo plano · est. N
  min"), when its run took a minute or more (`LONG_REPLY_MS`, from `meta.work.durationMs`) with steps behind it, or when
  it delivered something the reply doesn't already show (`proofOf(meta)`, docs/adr/doug-0040-proof-on-delivery.md);
- `line` for a quick reply with steps behind it;
- `shown` for a person who turned the steps on (`showActivity`): the steps under the reply, as before, so the switch
  keeps its meaning; background work is a card for them too;
- `none` when nothing is behind the reply.

A stopped or cut-short run's reply never gets the "Pronto" card: its stopped line says how it ended, and its steps
fold into the line. A run still at work follows `liveLook`: nothing until it calls something, then the line
("◌ Buscando… · passo 2 ›"), and past a minute the card.

**The card** (web `components/ReplyCard.tsx`, phone `features/chat/ReplyCard.tsx`): the conversation's card in the lab
look (raised surface, hairline ring, radius 14). Its head says how the work stands ("Em segundo plano", or the line's
words while it waits on someone) with the time on the right ("faltam ~8 min" from the agent's estimate, else "há 12
min"); a thin bar while something says how far it is (the plan's done steps, else the time against the estimate, never
full before it ends); the step it is on (the plan's current step, the question it waits on, else its last update) and
when the next update comes; then one row with "Passos · 1 de 4" opening the plan (✓, the ring, an empty circle), Abrir
thread, Tarefa #N and Parar in red, in sight as long as it works. Done, it reads "✓ Pronto em 7 min" with "Tarefa #97
fechada" on the right (finishing moves a work's task to done, `setWorkIssueState`), the chips of what it delivered,
"Passos · 4" closed and Ver resultado. The words come from `workCard` in `packages/client/src/lib/long-work.ts`, built
on the same `workLine` the task's screen still uses. A long reply without background work gets the same card, done:
"Pronto em 2 min", its chips, and "Passos · N" opening the run's own steps and the screens' trails.

**The line** (`ReplyLine`, web and phone): "✓ Feito · 2 passos ›" in the muted type of the old toggle, opening the
same steps in place, kept open or closed on the phone as it was left.

Simple screens keep this ADR's rules inside both: steps in lay words, no tool names, the working step as the verb alone.

**Not yet**: on the phone a run still at work keeps the working line above the composer (step, time, Parar, its steps
in a sheet), which already says what the web's live line and card say; the card shows once the run has posted.

## Adendo (2026-12-04): calm chat

People kept reading the conversation as a control panel: "✓ Feito · 7 passos" under every reply, "Pronto em 7 min ·
Passos · 4", "#97" beside a PDF, "ana@acme.com" as a chip, the two agents' pill "Doug ⇄ Rosa · esperando uma resposta
4 s" (its time spilling past the pill on a narrow phone) and the same wait said again over the composer. The owner
picked, from two reference apps, a conversation that shows only words and what was delivered.

**The rule** is `calmChat(org)` in `packages/client/src/lib/simple-mode.ts`: calm whenever the person didn't turn on
"Mostrar o que os agentes fizeram em cada resposta" (`!showsActivity(org)`), which is everyone's default. With the
switch on, every screen stays as this ADR and its addendum of 2026-11-27 describe.

In calm chat, on the web and the phone alike:

- **A reply speaks for itself.** `replyLook` returns `none` for every finished reply (no quiet line, no done card) and
  `card` only for background work still at work or in line. Its line (`workChatLine` with `calm`) says nothing at
  all, at work, waiting, in line, paused, done or stopped; failed, only "Não terminou".
- **What it delivered stays, as deliverables.** `calmProofOf` keeps files, pictures and pages; tasks and outside actions
  are the team's record, not the person's. The proof line sits under the words on its own.
- **Agents asking each other are their own business.** No pair row before or under a reply, on a reach line or where
  an answer arrived; no question, clock or "Ver" in the bar.
- **An agent at work is three dots** in a quiet pill at the conversation's end (web `CalmTyping`, phone the working
  line's calm branch), also while it waits on the agent it asked and while a long work here is at work or in line
  (`workKeepsBusy`). See "Three dots, nothing else" below.
- **The technical lines go:** which model answered and why, team checks, action receipts, memory changes it made on its
  own. (The DM header's model picker went too, and came back on 2026-12-09: see below.) What waits for a person's click stays (approvals, memory it
  proposes, secret requests, the reasons someone can't be reached).
- **A connector is a card:** the app's tile on a light plate, its name, "Conector", and one full-width button
  (Conectar, or Conectado greyed). No address, no "servidor MCP", no state sentence beyond the button.
- **A question is a card:** the first line bold, the rest muted, a × that skips it, the choices as rows lettered A, B,
  C (a number or the letter picks while the focus is in the card) and, outside the card, "Ou responda no chat abaixo":
  the composer answers it (`afterReplyAnswered`). No kind, no band, no field, no keys hint, no footer.

**In both modes** the pair row never spills past its rim: the subject gives way first, then the names and how it
went, the time always whole inside. A background work's line keeps its mark in a column of its own, so its words, its
actions and what opens under them start on one edge.

The folded line and the done card of the addendum of 2026-11-27 stay in the code: the switch on shows the steps
themselves (`shown`), so they no longer show by default.

### Bubbles for everyone, and three dots, nothing else (2026-12-04, later the same day)

The owner looked at the calm conversation on a phone and circled its last two lines: "Conferindo resposta do suporte.
Parar" under the reply, and the same sentence with the agent's name and Parar again in a bar over the composer. A
person who wants to know what an agent is doing taps its name (the DM's side panel, the agent's panel, the phone's
header), where its tasks and their stop already are. In the conversation itself there is never a sentence about the
work in progress, nor a Parar.

**Three dots, nothing else.** In calm chat, on the web and the phone:

- `workChatLine` with `calm` returns null except for a work that failed ("Não terminou"), so the line under a long
  work's anchor is gone while it works, waits, sits in line or is paused.
- The bar of long works over the composer (`ActiveWorkStrip`) is not drawn.
- Whenever an agent works here (a live run, an agent waiting on the one it asked, or a long work at work or in line,
  `workKeepsBusy` in packages/client/src/lib/long-work.ts), the conversation's end shows a compact, borderless
  floating indicator (web `CalmTyping`, phone the working line's calm branch) with a 15 px Pull-to-Refresh-style
  hopping Doug head beside three 4 px dots pulsing in turn (height 22 px): no border, no words (a screen reader hears
  "escrevendo"), no name, no clock, no Parar. An agent in its browser is the dots too; its browser card stays in its
  row.
- The composer's stop button and the agent's own panel still stop it. Esc no longer does (2026-12-22, the owner's
  request): a key people press to close things stopped agents by accident.

With "Mostrar o que os agentes fizeram em cada resposta" on, the working line, the anchor's line with its steps and
task, and the bar over the composer stay as before.

**One bubble look for everyone.** The owner took both the layout picker and the bubble tone picker away ("vai ser uma
só"): Confortável, Tudo à esquerda, Compacta and Clara/Forte are no longer offered on the web's Sua conta › Conversas
or the phone's Conversa. `chatLookOf` returns `{ style: "bubbles", tone: "light" }` for every conversation: received
bubbles sit on the left with a 6 px squared top-left corner and lightweight directional specular rim/surface depth, and
mine sit on the right with a squared bottom-right corner and matching lime-tinted depth (using pure per-side borders on
mobile with zero `boxShadow` or `BlurView`). A turn's rows still share their inner corners. Cards (a connector, a
question, an approval) use raised specular surfaces outside the bubble on its left edge, and delivered files sit in
subtle rounded pills. The other side's bubble keeps no time inside where the glass already hid it (the phone width and
the lab), and no room for one.

What stays each person's: the text size, full messages and where a conversation opens (and the phone's pull for
information). `channelStyle`, `dmStyle`, `channelTone` and `dmTone` stay valid in stored rows and in the API
(`chat-prefs.ts`, the route's schema) so an older client's save is still accepted; nothing reads them.

## Adendo (2026-12-06): no "Leu seu recado" under the reply

The owner took away the wells "Leu seu recado · …" and "Parou para ler seu recado · …" that a reply showed under its
tools for each message its run read while working ("não precisa disso"). The message itself already says it was read
("leu", the receipt under it, ADR 0029), so the reply repeated it. `toolItemsLive` no longer lists a `steer` item
(`ToolItem` is calls and what the agent said); the run's `steer` work stays in the live stream for the receipts. Gone:
the web's `SteerWell` and its CSS, `LiveTools`' `steerNote` and `readsOnly`, and the phone's `ReadWell`, `quoteOf` and
`TurnSnapshot.quotes`.

## Adendo (2026-12-09): the model picker back in the DM's header

The owner asked for the model picker back in the lab shape's DM header, beside the side panel's toggle, in calm chat
too: which AI answers is a choice the person makes, not a trace of the work, so it is not one of the technical lines.
`LabModelPickerButton` shows whenever the agent can be talked to, whatever `calmChat(org)` says (`DmPage.tsx`); a
phone width still leaves it to the agent's page.

Its pill follows the owner's reference: the maker's logo, the model in muted ink and its effort in full ink beside it,
"Opus 5.5 Alto" (no AI name when the logo says it, no dot). A click opens a wide dropdown (600 px, two columns) under
the pill: on the left, on the darker ground, the AIs as a grid of 40 px plates four to a row with their use rings and
"+" to connect one, then the account it thinks with and its use, and "Vale a partir da próxima resposta."; on the
right the chosen AI's name with its logo, the search and its models by account, the effort on the chosen one's plate.
Below 560 px the two columns stack.

## Adendo (2026-12-10): auto-moved long work in calm chat

When the safety net moves a long-running run to background work (`work_auto_moved`), `workAnchorBody` used to clear the text while `calmWorkLine` cleared the status line, leaving an empty avatar row in calm chat even as the sidebar still previewed `"Isso vai levar um tempo..."`.

- **Silent when the run already spoke (`meta.longWork.silent`).** If the run already posted spoken words in the conversation (`quick_ack`, `say_now`, or an earlier spoken reply — not bare approval/secret/question cards or `mediaAfter` stickers), `moveToBackground` marks `meta.longWork.silent = true` and publishes without `channel.activity`. It is excluded from DM/channel `lastMessage` previews, unread counts, thread counts/previews, notifications, and WhatsApp group mirroring. In calm chat, `silentWorkAnchor` hides the row across all work states (including before `longWork` attaches) while `activeLongWorks`/`busyWork` read unfiltered conversation messages so the three dots stay alive.
- **Visible bubble when the run stayed mute.** Otherwise, `moveToBackground` writes `chat.body.work_auto_movedOver` (no `~10 min` promise). While active, calm chat (`workAnchorBody` with `{ calm: true }`) and sidebar previews (`previewBody`) both show `work_auto_movedOver` cleanly above the three dots without sending a notification; once finished, `silentWorkAnchor` hides the anchor row so the final reply speaks for itself. Technical mode (`showActivity = true`) keeps `AnchorWorkLine` with no duplicate text.

## Adendo (2026-12-13): live reasoning and collapsible steps while working

Showing only three silent dots while an agent runs multi-step work made users think the conversation had frozen. In calm chat (web `CalmTyping`, phone `WorkingLine`'s calm branch), the hopping Doug head and pulsing dots now carry a quiet single-line live headline (the current lay-language step when a tool is running, else the latest streamed reasoning thought, else "Pensando…") and expand on tap to reveal the streamed model reasoning (`agent.reasoning`, throttled and credential-redacted in `executor.ts`, never stored) together with in-progress steps and plan items (`liveCalmSummary` in `packages/client/src/lib/work.ts`). Finished replies stay clean as before.

## Adendo (2026-12-14): agent-to-agent handoff chain visible in calm chat

Users need transparency into which agent delegated to another agent and what each hop returned, including parallel and nested chains (`A → B → C`), without turning on technical tool logs. Agent-to-agent handoffs (`ConsultPairRow`, `LiveConsultTree`, `ConsultExecutionTree` on Web/Desktop and `MobileConsultTree` on Android/iOS, plus task timelines via `GET .../issues/{issueId}/consultations`) now remain visible as a compact expandable chain in calm chat too, showing initiating and receiving agents, purpose, status, returned result, execution duration, and token usage when available. Technical tool calls, receipts, and stand-in lines remain hidden in calm chat.

## Adendo (2026-12-24): a settled approval leaves calm chat

This amends "What is for the person never folds" for approval cards. Folded to a title and "Aprovado por você", a card
still took a row of the conversation for good, with nothing left on it to see or do.

- **One rule**, `approvalSettled` in `packages/client/src/lib/approval-card.ts`, read by the web and the phone through
  `useHiddenApprovals`: an approval is settled once refused, once approved and its action ran (`result.ok`), or once a
  newer request took its place. A card with several requests leaves only when all are settled.
- **It stays** while waiting, running, scheduled ahead (it can still be canceled), expired, canceled without a
  replacement, or approved with an action that failed or never ran.
- **Only the drawing changes.** The message, the approval and the audit row stay on the server, and Aprovações lists the
  request as before. A link to a card that left opens its request there.
- With "Mostrar o que os agentes fizeram em cada resposta" on, nothing leaves. A message people replied to in a thread
  also stays, because the thread hangs from it.
- Every other card (connect an app, a secret, a proposed agent, a question) keeps its rule.

# doug-0152: A card holds its task, never the conversation

Status: accepted, 2026-12-08. This instance's own. Amends docs/adr/0182-approvals-keep-their-order.md (its order holds
within one run, no longer across runs), docs/adr/doug-0091-steer-like-lab.md (what a waiting run takes) and
docs/adr/doug-0039-connect-and-continue.md (a message beside the Connect card).

## Context

An agent's run that needs a person parks on a card: an approval, a question (`ask_user`), a secret, an app to connect
(`request_connection`), help in the browser or on the computer, a device (`wait_for_device`), long work paused near a
limit, a mission's own decision. Until now the card held more than its run:

- an open question took the person's next message in the conversation as its answer, whatever it said;
- one approval card per agent and conversation collected every run's actions, and a decision, refusal or expiry on
  task A held, woke or cancelled the actions of task B behind it (ADR 0182 across runs);
- a message beside a browser, device or connection card went into the parked run, which then stopped waiting or
  read it as the card's answer;
- the apps took the parked run for one at work: no "pensando…" for the new message, and the bar over the composer
  said the card instead of the agents at work.

People ask for something else while a card waits all the time. The card should hold only the task that needs it.

## Decision

**A person's message reaches a run parked on a card only when it quotes it.** In the apps (`origin: "app"`), a quote
of the card's message (`meta.replyTo`, written by the server) or of any message of that run reaches it; any other
message is a new request and gets a run of its own, beside the waiting task, which stays as it was.

- `holdsMessages(db, run, from, quoted)` (`packages/engine/src/run-hold.ts`) is the rule. Always held: an approval, a
  secret, a mission's own wait, a usage pause. With a person's message: also an open question, and, unless the message
  quotes this run, a browser or desktop handoff, a device and a connection. Another agent's answer (`ask_agent`) is
  no card: a run waiting only on it still takes messages. Without a person (an agent's message, a notice) the old
  rules stay.
- The insert is one statement (`insertMessageWithRuns` in `messages.ts`): `parkedOnCard(r)` reads the run's pending
  calls, `quotesRun(r)` whether the message quotes its card or its trigger, `cardHolds(r)` = a person, parked on a
  card, not quoting it. Such a run is neither `active` (the message doesn't steer into it) nor in the way of a new run
  (`held`); a quote of the card in the main timeline still reaches its run.
- `afterSteered` and `dispatch` read the quote (`quotedRunId`) and pass it to `holdsMessages`; a quote that lands on a
  waiting sibling goes through `onMessageWhileWaiting` there (`toWaitingRun`).
- **A question is answered on its card or by a quote of it.** The `answered` statement matches the quoted message
  (`agent_questions.message_id`). Surfaces that draw no cards (WhatsApp, the extension's surface, MCP, the portal)
  keep the old answer by plain reply, since a quote is all they could send.
- **Approval cards are per run.** `openApprovalCard` matches the run; `notRunAfter` (an earlier action refused or
  expired after a later one was approved) looks only within the same run. The cross-run order of ADR 0182
  (`blockersOf`, `heldBehind`, `resumeHeldRuns`, the "wake line") is gone: task A's refusal never stops task B, and
  B can run first. `supersedeApprovals` still retires an older request for the same agent, tool, connection and
  target in the same conversation (its card and its thread), now that each run has its own card.
- **CLI sessions** (`cli-session/bindings.ts`): a session busy with a parked run is never shared; the new run starts
  a session of its own at once, so it never waits on the card. Two turns writing one session would corrupt it.
- **One screen.** Help in the browser or on the computer (`waitIfPersonInControl`) still holds that screen for the run
  that asked; another run of the agent is told so and that its other tools still work.

**The apps.**

- Web `ChatCards.tsx`: calm chat's question has a last row, "Outra resposta" (or "Responder" without choices), that
  opens a field on the card; the hint under it says to answer there or quote it (`question.answerHere`, replacing
  "answer in the chat below"). The full card already had its field.
- Phone `cards.tsx`: the same row opens the free answer's sheet (`AnswerForm`); the same hint.
- Web `ChannelPage.tsx`: `WORKING` (a run a new message steers into) is `thinking`, `queued`, `running`, so a message
  beside a card shows its own "pensando…" at once. The bar over the composer counts the agents at work beside a
  waiting card ("2 em andamento", `ask.bar.working`); under the last message both lines were already drawn.
- Phone `ChatScreen.tsx`: the working line (`workLine`) stays in the timeline beside `AskBar` and `WaitingHereBar`.

## Consequences

- Asking something else while a card waits works as people expect: a new task starts, and the card stays open with
  its task until someone answers it.
- An answer typed in the chat without quoting the card no longer reaches the card: the card says how to answer, and
  answers on it in words. WhatsApp and the other cardless surfaces are unchanged.
- Several cards of one agent can be open in one conversation, one per task; approving them is per card.
- One exception since 2026-12-21: the edits several agents ask for on one Google Doc in one conversation share a card
  (`doug-0219-google-docs-edits.md`, decision 17).
- Held by `packages/engine/test/{questions,question-addressee,approval-order,approval-supersede,approval-cards,
  connection-requests,waits,delivery,device-tools,browser-handoff,withdraw-request,conversation-flow,
  message-statement-parts}.test.ts`, `apps/web/test/task-scoped-cards.test.ts`, the calm question's tests in
  `apps/web/test/round.test.tsx` and `apps/mobile/test/features/task-scoped-cards.test.ts`.

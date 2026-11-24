# doug-0066: Background work says it in one line

Status: accepted, 2026-11-24. This instance's own. Changes how ADR 0121's anchor and line read in the conversation.

## Context

A message that went to the background said the same thing four times. The agent's `say_now` line told its plan ("Conferindo a que pergunta o 'a 1ª' responde antes de passar pro trabalho do vestido longo."). The server's anchor said "Isso vai levar um tempo, então sigo em segundo plano. Te aviso aqui. O próximo update deve sair em ~10 min." The work's line under it, a plate, said "Em segundo plano · 5 min · próximo update em ~10 min · Parar" over the last update. The thread's line said "Trabalhando · 8 min". The owner asked for it compact: the agent answers as a person would ("Entendido, vou com a 1ª."), and one line says it is in the background and how long it should take ("Em segundo plano · est. 5 min").

## Decision

- **The agent says it got it, in a few words.** `say_now` and `work_in_background`'s `say` are a short confirmation of what it understood, as a person would say it, never its plan or steps (`say-now.ts`, `work-tools.ts`, `context.ts`). `say` has no "in the background" and no time either: the line says both.
- **The agent estimates.** `work_in_background` takes `estimate_minutes`, and `post_update` takes it again when what is left changes. It is stored as when the work should be done, `agent_works.estimate_at` (made by `EXTRA_COLUMNS`), and sent as `WorkView.estimateAt`. A work that waits in line gets no estimate, since it hasn't started.
- **One line.** `workLine` (`packages/client/src/lib/long-work.ts`) reads "Em segundo plano · est. 5 min" while the estimate holds, and "Em segundo plano · 12 min" (how long it has worked) without one or past it. When the next update comes is its own field, `next`, and no longer part of the line's text.
- **Quiet under a message.** On the web, the line under the anchor is `WorkLine quiet` (`packages/ui`): no plate, the mark and the line. Its `next`, the last update and its actions (Parar, Tarefa #, Abrir conversa) show while the message is hovered or holds the focus. Where there is no hover (a touch screen) they always show. What it waits to hear always shows. The task's card keeps the whole line (`workLineText`), the plate and everything under it. The phone keeps its card, with the compact line.
- **No server paragraph.** The anchor the safety net writes (`work_auto_moved`) shows no words in the apps (`workAnchorBody`): the line under it says it all. The stored fallback stays for previews and notifications.
- **The thread doesn't repeat it.** A thread line under an anchor whose work still goes leaves out "Trabalhando" (`ThreadReplyLine`'s `workShown`): it keeps the replies, the people and a waiting or a return.

## Consequences

- An agent that gives no estimate shows elapsed time, as before, so older runs and brains that skip the field still read right.
- Parar is one hover away under a message. It is still on the card, in the task manager and on the phone.

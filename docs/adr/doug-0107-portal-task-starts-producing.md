# doug-0107: An agent put on a portal card starts producing, says what it starts with, and doesn't collide with itself

Status: accepted, 2026-12-02

## Context

On 2026-12-01 a person made a card on the portal's schedule for a carousel (task #296): the description gave the number
of slides, what each one holds and links to two Drive folders; the production day was today; they put the agent on it.
From where they stood nothing began, so a minute and a half later they wrote to the same agent in a channel, and the
carousel was delivered from there. The run's own trail (`agent_runs`, `agent_run_steps` and the messages, read only)
says the agent **did** begin, at once, and that four things hid it:

| UTC | What happened |
| --- | --- |
| 22:03:40 | The start ("Please implement issue #296.") and the agent's run in the task's own conversation. |
| 22:03:44 | The agent called `say_now` with a line that named the work and the number of slides. The tool **refused** it: "Nobody reads this conversation as it goes". |
| 22:03:46 – 22:05:04 | The agent read the board, listed both Drive folders from the description, downloaded and imported ten files, and began the kit. |
| 22:03:55, 22:04:05 | The same start line twice more, one per save of the card (fixed by doug-0104). |
| 22:04:12 | The only line the task's conversation showed: `"<title>" é para hoje.` It is not the agent's: `watchPortalDates` wrote it, as the right hand, the moment the card's day became today (`source.nudged = <day>:today`). |
| 22:05:23 | The person wrote in a channel that they had put up a task to produce today. The router woke the same agent there: a second run, in another conversation, working in the same delivery folder. |
| 22:06:55 | The task's run found its working file changed by someone else and wrote that it wouldn't send a second version, because the task was already being made in another conversation of the agent. |
| 22:07:40 | The channel's run delivered the review. |

So the causes are four, none of them "the agent doesn't produce":

1. A task's own conversation (channel kind `task`, ADR 0145) was left out of `say_now`'s places: `sayNowApplies` asked
   `movableRun`, which accepts only a `channel` or a `dm`. Everyone who sees the task reads that room as it goes, yet
   the agent working there could never say its first line.
2. The line a person did see first was a notice written by code, and it reads as the agent's first answer.
3. The card's brief (`portalPost`) told the agent where the card is and how to read it, not to begin: no production day,
   no card type, no links, no "do it now", no first line. It also named `send_for_review`, the **video** review, for any
   post, though a picture, a carousel or a story goes through `send_design_for_review`.
4. The agent's second conversation knew nothing of its first: "Your open tasks" listed the task as `in_progress`, which
   says nothing of a session already making it, so it began the same piece in the same folder.

The start line itself (`meta.bodyCode: issue_work_start`) is worded by the apps in each reader's language
(`chat.body.issue_work_start`: "Pode fazer a tarefa #296." in pt-BR), so what people read was never English. What
the **agent** read, and what any place that shows the stored text shows, was.

## Decision

- **The first line goes where the task is followed.** `say_now` applies in a task's own conversation when a person is
  behind the run (`inTaskRoom`, in `works.ts` beside `movableRun`). It still refuses an agents' DM, a mission's thread,
  background work, a routine's run, and a run started by another agent with no person behind it. The task's conversation
  never becomes long work: `movableRun` stays false there.
- **The card's brief begins the work.** For an agent asked to do a card that is still to be made (stage `todo` or
  `doing`; not one the client is reading or asking a change on, not one the agent was only called into), `portalPost`
  gives the card's type, stage, production day and post day, lists the links written in the description and the files
  already on the card, and says: make it now from this material, open every link yourself, don't ask for what the card
  gives, ask once only for what is truly missing and keep working meanwhile. Its first move, in the same response as its
  first work call, is one line to the people of the task (`say_now`) naming what it starts with, then a short
  `comment_issue` at each real step.
- **The right review tool.** A reel or video is delivered with `send_for_review`; a picture, a carousel or a story with
  `send_design_for_review`, naming the task.
- **The day line doesn't speak over the agent.** `watchPortalDates` doesn't say "is for today" on a task whose agent is
  at work on it (`portalAgentWork`, state `working`); the post is still marked, so the line isn't said later. A task whose
  agent isn't on it yet, a task waiting in the agent's queue and one held by a person are told as before, and "was for
  yesterday" is told to everyone.
- **The start is written in the person's language.** `askAgentToImplement` writes the line in the language of the person
  who asked (`issueStartLine`: the same words the apps use, English where a language has none, "Please implement issue
  #N." for English); `meta.bodyCode` and `bodyParams` still let each reader's app word it again.
- **The second conversation reads where the first is.** "Your open tasks" and "Already in review" mark a task another live
  session of the same agent works on from another conversation (`sessionsElsewhere`, by `agent_runs.issue_id`) with "a
  session of yours is on it now, in its own conversation" (or "in another conversation"), and say once under the list:
  don't start it again, don't touch its files from here, tell the person it is on and that what they write in the task's
  own conversation reaches that session at once. A run in the room being read, a run that ended and a routine's run
  don't count. Which tasks the list shows stays what `openTasksBrief` already showed the run (its visibility rules).

## Not decided: moving the person's message by code

The task's run could be handed the message a person wrote about the same task in another conversation (`moveToSibling`
does it for a quote inside one conversation). It isn't done. Whether "I put up a task for you to produce today" is about
card #296 is a judgment about meaning, and a wrong guess swallows a question in a room that isn't where it was asked,
while the right guess costs one reply. The agent, which can judge, is told where its other session is (above) and
answers where it was asked; the person's own message in the task's conversation reaches the running session live, as any
message in a conversation does. Reconsider if the trail shows the second conversation still doing the work again.

## Consequences

- No new setting or environment variable. No migration. The apps' strings are unchanged.
- The agent's prompt grows by a few lines for a card to be made, and one line per task another session is on.
- Tests: `packages/engine/test/portal-task-starts-producing.test.ts` (the brief, the review tool by kind, the language of
  the start, the day line, the second conversation's list) and `packages/engine/test/say-now.test.ts` (the task's
  conversation as a place for the line, and the run no person is behind as a place that refuses).

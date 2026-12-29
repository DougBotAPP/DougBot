# doug-0256: An agent that talks while it works

Status: accepted, 2026-12-29. This instance's own. Amends ADR 0121 (narration is never posted), ADR 0207 (one line per
run), doug-0091 (what a message mid-turn cuts) and doug-0098 (no preamble before work). Builds on doug-0037 (the lists
of short lines), doug-0042 (`set_goal`), doug-0068 (an agent as a CLI session) and doug-0226 (initiatives).

## Context

In two weeks of one workspace, on Claude Code, a direct request that took over a minute showed its first words after a
median of 97 s, and a message sent during the work was answered after 28 s. `say_now` ran in about a quarter of those
runs. `set_goal` ran in 7 of 422 runs with four or more calls. Of 124 initiatives in a month, 2 led anyone to act.

The pieces existed and depended on the model remembering them. Three things made it worse:

- The agent often did write a line before its first call, or the answer to a question, but narration never reaches the
  chat, so it arrived with the final reply.
- `say_now` refused a second line in a run, the answer to a person's question included.
- With high effort the model can think for half a minute before its first word, and a message was only read at the next
  call. Cutting in was not enough: it thought as long again before answering.

## Decision

### 1. The agent's own words reach the person at two moments

What it writes right before a call is posted as the work's **opening**, once, and as the **answer** to a message of a
person it read mid-work, once per reading (`spoken-narration.ts`, `sayOnTheWay` in `say-now.ts`). All other narration
stays on the steps. No other model is asked. `say_now` follows the same rule, decided under the run's lock, so the tool
and the text never both post one moment. The posted line carries `meta.sayNow` with, for an answer, the id of the message
it answers; a reply that repeats it loses those sentences (`withoutSaidNow`).

An opening waits until 3 s after the run was claimed, so a quick answer goes out alone. Names of tools, paths and code
are refused in an opening, and sign-ins in both.

The runner says when a call's input begins (`call_writing`), since a whole file can stream for many seconds before the
call starts. The event is optional: an older server drops it, and with an older runner the words go out as the call starts.

### 2. A silence is filled

A person's request with no word after 5 s gets one line of doug-0037's lists, by code, in Portuguese or English and only
where the person uses that language. The agent's own opening is then left out. The 5 s hold for a request that names work
done with tools (a file, a script, a page, a search); any other waits 15 s, since a filler before three captions asked
for "only the captions" spoils the answer.

### 3. A person's message cuts a thought, not an answer

Claude Code takes a person's message at once also while it thinks, waits for the model or writes a call's input. While it
writes text the runner holds the message until it is known what that text was: before a call it cuts in there, and an
answer is finished first.
The model call that answers runs at low effort, unless the turn is younger than 5 s with no call yet (the message is part
of the request), and the next call goes back to the turn's own (`hasten`), through the live
setter of doug-0093. If going back fails, the next turn sees the difference and sets it again. What the cut stretch had
written is not joined to the final reply. A cut turn reports no usage of its own, so what it spent is read from the
process's running total and counted.

### 4. Work of several steps has a goal

A long request, or one that lists or chains things to do, says beside it to send the goal with the first work call
(`GOAL_TURN_NOTE`). Otherwise, after 2 work calls with no goal, the turn reads one note asking for it at its next step
(`GOAL_REMARK`, `remark` in `live-steer.ts`), once per turn and never cutting a running tool.

### 5. Looking one step ahead

`# Follow through` asks the agent to schedule its own check-back when what it delivers waits on someone or a date, and
`follow_up` is in hand from the start of a CLI session. A scheduled check brings the reversible part already done and one
question a yes answers, or stays quiet. Permissions, approvals, quiet hours and the daily limit are unchanged, and
nothing external is sent without the approval it needed before.

A plain duration ("daqui a 5 minutos", "in 2 hours") is read by code before any model is asked.

## Consequences

- More messages per task: an opening, and one line per message sent mid-work. They notify nobody.
- A cut thought is paid for and thought again. The step right after an answer is planned at low effort.
- `# Conduct` and `# Follow through` grow by about 550 characters together.
- Codex, Gemini and API models get the opening, the answers and the goal through their own events, without the cut.
- No migration, and no new permission.

## Not done here

The memory reviewer of doug-0096 stays a workspace's choice. A goal that outlives its run needs a table of its own. Which
model an agent uses is still set per agent.

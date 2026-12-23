# doug-0042: The goal of the work

Status: accepted. This instance's own. 2026-11-23. Builds on ADR 0097 (how every turn ends), ADR 0109 (untried ways),
ADR 0167 (unbacked claims), doug-0040 (proof on delivery) and doug-0041 (what the Doug does by default).

## Context

An agent's work runs from a request to a reply: it understands the request, looks around, picks a way, gets what it
lacks (doug-0039), does the work and delivers with proof (doug-0040). The turn-end judge (`continuationVerdict`)
decides whether the run is done. Three things were missing for "the end is the goal, the means are hypotheses, reality
is the judge":

- **The end was never written down.** It lived in the request's words, read again by the judge on every turn end. Nothing
  said what "done" means for this request, so the judge weighed the reply against its own guess.
- **The means were not marked as tries.** What the run tried is read from its steps (`triedCalls`) and the escalation by
  tool family exists (ADR 0097 addendum 2026-11-20), but only as the answer to a give-up, not as a rule while working.
- **The judge asked "did it finish?", not "is the goal reached?"** Proof on delivery checks that a claim is backed, not
  that what was delivered is what was wanted.

Production, 30 days to 2026-11-20: 15% of runs ended at the continuation cap with the judge still saying not done.

## Decision

**Before work of more than two steps, the agent writes down the goal.** A built-in tool, `set_goal`
(`packages/engine/src/run-goal.ts`), takes the goal in one line and one to three checks about the result itself (a file
in the Drive, a message sent to someone, a number that matches), never the steps. It is listed in every run with an id,
routines included, in hand from the first round on a computer brain (`bridgeToolsFor`), allowed by every run policy
(`self`: it changes nothing outside the run), and not counted as work (`UNCOUNTED_TOOLS`). A second call replaces the
goal, for when the person changes what they want. "# How you work" says when (`SET_GOAL_LINE`, only where the tool is
listed), and the right hand's "# How you resolve" names it in its plan line.

**The run keeps it.** The call's data carries the goal (`goalOf`: one line each, no secret, checks without repeats, at
most three) into `Transcript.goal`, from the model loop and from a computer brain's bridge alike (`absorbToolData`,
`mergeToolEffects`). No table: it lives and ends with the run.

**The judge weighs the reply against it.** `continuationVerdict` gets `goal` in its state: `done` needs each check met as
`tried` or `proof` show it, or the reply saying plainly which one couldn't be and why; a reply that reads as finished with
a check neither met nor said to be out of reach is `continue`. The request still wins where the goal reads it wrong.

**A nudge back to the work carries it.** When the turn goes on because of a promise, an untried way or an unbacked claim,
the nudge ends with the goal and its checks (`goalReminder`, `withGoal` in `decideTurnEnd`), so the next round works
toward the check still open, not the last thing it did. A question, a secret or a wording hold don't.

**The means stay hypotheses.** The line in "# How you work" says each way of doing it is a try: when one fails, switch,
the goal stays. The escalation by tool family on a give-up is unchanged.

## Consequences

- One more tool in every run's list (about 600 characters of schema) and one more line in "# How you work" where it is
  listed; the same text for every agent, so the cached prefix is shared.
- A run that sets a goal costs one tool call more; quick answers are told not to.
- The judge reads a few more lines on a turn end with a goal; no extra judgment.
- In the apps the call reads as updating the plan (`set_goal: "updatingPlan"` in `packages/client/src/lib/activity.ts`).
- Not yet: the goal outlives its run (a task's or a conversation's goal read by the next run and by the ronda), and the
  proof line naming which check each item meets. Measure first: the share of runs ending at the cap with the judge
  still saying not done, before and after.

## Addendum 2026-12-23: a doubt about proof doesn't send finished work back

The turn-end judge reads the ends of long outcomes. Asked whether every `done_when` was shown met, it called finished work unproven in all 8 send-backs of 44 measured runs, each costing 5,000 to 20,000 tokens and more waiting. Its `continue` and `unbacked` no longer send a run back when the work stands in the run's own calls (`workShown` in `continuation.ts`): a call that changes something worked and the last call didn't fail.

The judge's word stands when the reply leaves something for later or says what it couldn't do, when it claims what no file or script can back (sent, posted, booked, a picture), when the request asks for an act outside, when an agent it names wasn't reached, and in scripts these words don't read. What is lost: a check the agent skipped and didn't mention is no longer caught here when everything it ran worked.

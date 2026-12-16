# doug-0122: a spent model quota, and waking on a new AI

Status: accepted (2026-12-03). This instance's own; amends doug-0094.

## Context

A new install with a free Gemini key never got an answer: "Automático" picked a model whose free daily quota is 20
requests, the 429 read as an ordinary rate limit, and the run waited on a ladder of 2 to 60 minutes with a generic
note. Changing the AI or writing again didn't wake it. On the same key another model had quota, and the large tier's
model was not offered to new users at all.

## Decision

- A 429 that names a daily limit, or none on the key's tier, is a spent quota (`ProviderError.quota`, with when it
  renews if the provider says).
- An agent on "Automático" answers the same run with another model of the same provider on the same key, for a spent
  quota or a model the provider doesn't offer it, through the Model Gateway. The refusal is remembered per
  workspace, key and model (`model-quota.ts`), in memory as the other provider holds. A model a person fixed never
  changes.
- With no way out, the run waits for the renewal at once (never past the day a run waits at most) and its note says
  what happened, until when and what to do, in the reader's language.
- A run parked on a provider outage tries again at once when its agent's model or brain, a person's own AI for the
  right hand, or a workspace key changes. A person's new message tries it once too, except while it waits for a
  daily quota whose renewal is known.
- Stopping such a run is the ordinary cancel of a waiting run.

## Consequences

- A restart forgets the spent models: one refused call teaches each again.
- A key change wakes every parked run of the workspace; one whose AI didn't change spends one try.

## Addendum 2026-12-03: a model the key can't answer with at all

The apps save a choice by intent ("Mais inteligente") as an exact model, which can't be told from one a person typed
in without a new column. Google answers 404 "no longer available to new users" for Gemini 4 Argon, and its free tier
gives a limit of 0 of Gemini 4 Neon and of Carbon, the successor the 404 names: an agent put on one of them never
answered.

- A model the key can't answer with at all (`keyLacksModel`: a 404, or a limit of 0 on its tier) gives way even when
  fixed, to the provider's other models on the same key, with the same memory. The agent's model stays as the person
  chose it, and the reply says which refused and which answered (`meta.modelStandIn`).
- A spent quota that renews still keeps a fixed model: the run waits. A pinned account never moves.
- The catalog is unchanged: no key here reaches Carbon (limit 0 on the free tier).

## Addendum 2026-12-04: an overloaded model gives way too, for "Automático"

A self-hosted test saw Gemini answer 503 "overloaded" for one model for over 17 minutes while another model of the same
key answered at once, and an "Automático" agent waited the whole time. Now, for "Automático" only, a provider failure
that reads as unavailable (`provider_unavailable`) sets that model aside for `OVERLOADED_MODEL_MS` (10 minutes,
`noteOverloadedModel`) and the same run answers with a sibling on the same key, as for a spent quota. A fixed model still
waits: the person chose it. The waiting note for a provider that is down (`provider_wait_down`) now also says the agent's
AI can be switched to get an answer at once.

## Addendum 2026-12-04: no wait for a quota while another model is only passing out

A free Gemini key during long 503s: every other model of the key was set aside for 10 minutes, so "Automático" ran on
the one whose daily quota was spent and parked the run until its renewal, up to the next day, while another model of the
same key answered in under a second. A new message didn't wake it. This replaces, in the decision above, that a message
doesn't try a run waiting for a known renewal.

- A model set aside as overloaded is told apart from one out of quota or not given to the key (`modelOutOfQuota`). With
  none free, the one that failed longest ago is asked again before one with no quota: when the run picks its model
  (`unspentModel`), and in its failover, past the overload's or a rate limit's cooldown, never past one on the key itself
  (`modelsStillInQuota`). Each is asked once per attempt.
- A run waits for a renewal only when every model of the key is out of quota or not given to it. Otherwise it waits as
  for an overloaded provider: the same note and ladder, minutes and never the renewal.
- A person's new message tries a parked run once, a spent quota's too, known renewal or not, on the choice of model at
  that moment. It costs one refused call per message while the quota is really spent.

## Addendum 2026-12-04: a stand-in of "Automático" has a deadline for its first output

In the same self-hosted test, the model "Automático" switched to took 11 minutes 19 seconds to say its first word, over
a connection that only trickled bytes: no second switch, no notice, the run just "writing".

- A model standing in for "Automático"'s pick (another model of the same provider, taken in the failover or already at
  the start of a run) has `SUBSTITUTE_FIRST_OUTPUT_MS` (90 seconds) to produce its first output: text, a tool call or
  its reasoning. A model that is going to answer starts well within that.
- The Model Gateway holds the deadline (`GatewayCall.firstOutputMs`) and aborts the stream itself; what the cut call
  had already cost is recorded as for any stopped call. Adapters say when output starts (`StreamOptions.onOutput`), so a
  reply that is only a tool call or a long thought isn't cut; the stream's own events and keep-alives don't count.
  OpenAI streams nothing of its reasoning, so its opening of a reasoning item counts.
- Cut, the model is set aside as an overloaded one and the run goes to the next sibling. With none left it waits at once
  as for a provider that is down, with the note that offers switching the agent's AI (`provider_wait_down`), never
  retrying in silence.
- No deadline for "Automático"'s own pick, a model or backup a person chose on another line, the house AI, or once the
  output has started: a long reply is never cut.

## Addendum 2026-12-04: a wait's note names no model the person didn't choose

The same test's first note said the daily limit of Gemini 4 Neon was used up: a model "Automático" had tried on its own,
the last one to refuse.

- A spent quota's note names a model only where a person chose it: the agent's own fixed model, or one of its backups.
  Otherwise it is the key's quota at the provider (`provider_wait_daily_quota_key`, with `_unknown` when no renewal was
  said), as with "Automático" or a stand-in for a model the key can't answer with.
- The note that a provider is down already names the provider alone. The line under a reply that a stand-in gave
  (`meta.modelStandIn`) on a key names the fixed model the person chose and the one that answered, and "Automático" on
  a key never writes it.

## Addendum 2026-12-04: a model the key doesn't offer never decides how a run ends

With every other model of the key out of quota, a run whose last refusal was a model the key doesn't offer (Gemini 4
Argon's 404) failed instead of waiting, and one ending on a tier limit of 0 (Neon) waited minutes with no renewal. A new
message to a parked run of a fixed model the key doesn't offer asked for that model alone and ended the run.

- A model the key doesn't offer is a 404, a tier limit of 0, or the provider's words that it has no such model
  (`model_not_found` with no quota). It renews nothing.
- With nothing left to ask, a run waits for the quota that renews first among the models it asked or may switch to
  (`quotaToWaitFor`), whatever refused last, and its note is the key's (`provider_wait_daily_quota_key`). It fails only
  when none of them is waiting on a quota.
- A model the key doesn't offer, with every other aside, gives way to the one whose quota renews first
  (`unspentModel`): a new message asks a model that may answer.

## Addendum 2026-12-04: a coding plan's "Automático" is never named by its pick either

The rule of the addendum above, now on a computer's plan too: on "Automático", what people read names "Automático" or the
plan, never the model it mapped to. This replaces the earlier words there, which named that model.

- A wait on one model's refusal (its own limit, the region it needs, switched off) is marked as "Automático"'s
  (`waitingForBrain.auto`). Its note is `plan_model_auto_*`, and the task list, the widgets and the right hand's card
  say "a model Automatic uses" in the reader's words (`auto`, `modelAuto`). The wait still keeps the model's id: only
  that model's reset or answer wakes it.
- The server sends "Automatic" where an app older than these fields reads a model's name (`AUTOMATIC_PICK`).
- The line under a reply that "Automático" gave with another model names neither the refused one nor the one that
  answered (`meta.modelStandIn.auto`, which stores no labels). Its button stays, as "use the one that answered for
  all", and opens the key's models on that one, where the person sees and chooses it. A reply stored before reads the
  same.
- A model a person chose is still named. The AI settings pages, where models are chosen, are unchanged.

## Addendum 2026-12-04: a provider's words name no model either

A wait's note that repeats the provider's words ("answered with an error (…)") could name a model nobody chose. What
people read of those words now has every model taken out and the rest kept (`withoutModelNames`): the catalog's ids and
names, and any id of the Claude, GPT, Gemini and DeepSeek families that carries a number or a model's word, each read as
"…". An address ("gemini-api") and a program ("claude-code") stay.

- Applied to a provider's words as notes and a failed run's reason show them (`providerFailureOf`), and to a coding
  program's words in the same note. The run's steps keep the error as it came.
- This takes the name out of a person's own model too: where it matters, the agent's settings say which model it is.
- A coding program's own failure on a run or on the right hand's card ("stopped with an error (…)") still says its
  words as they came.

## Addendum 2026-12-04: a button and a profile name no model Automático picked

A later self-hosted test found the "Pensa com" button reading "Gemini · Gemini 3.5 Flash-Lite" and the profile "IA
Gemini · Modelo Gemini 3.5 Flash-Lite", as if the person had chosen it: both showed the model that last answered. This
replaces that part of the earlier design (the model at the account button), and applies the rule above to every place
that says who thinks for an agent: the header's button, the profile, simple mode's AI block, and the Painel de IA and
its sheet (doug-0017, doug-0045).

- With no model chosen (Automático, or a coding program's own default), those places say "Automático" with the provider
  or the plan ("Automático · Gemini" beside the logo, "Modelo Automático" where the AI is said on its own). A model a
  person chose is still named.
- The server no longer reads what last answered for an agent, and sends no such field (`answered` is gone from the
  agent's brain line), so an older app can't name it either. On a coding plan the line says `auto`, not the plan's
  default model.
- What each model spent is still in the usage views, and the AI settings pages, where models are chosen, are
  unchanged.

## Addendum 2026-12-04: the screens beside a quota's note agree with it

The same later test found the note saying the daily quota was used up, with its renewal, and the pane beside it saying
the AI provider was down. A run parked on a spent quota now says so wherever its wait shows, not only under the message:
the agent's line (`status.quota`), its work in lists (`work.quota`) and the task manager's row (`work.quota`), with when
it renews. The lists' short words read as out of limit, and the task manager and the agent's pane count it as a wait on
its AI, never on a person's reply.

## Addendum 2026-12-04: the pickers offer no model the key can't answer with

The same test followed a note's advice ("switch my model") into a picker that opened on another maker's tab and offered
Gemini 4 Argon and Neon, which that key had already refused.

- The agent's brain view lists the API models the workspace's keys can't answer with at all (`lackedModels`, from the
  memory above: `keyLacksModel`). With several keys of one provider, only a model all of them refused counts.
- The model picker, simple mode's, the intents of the Painel de IA and "Quem pensa" leave them out. The one the agent
  runs stays, marked as refused by the key. As the memory is in process, after a restart or once it ends they show
  again until a call is refused.
- The picker opens on the AI the agent thinks with: on Automático with several keys, the maker the server says it runs
  on. Which tab is open is no longer fixed at the first render, before the workspace's models are in.

## Addendum 2026-12-04: our technical words are not the provider's

A note read "Gemini respondeu com um erro (provider error)": the provider had explained nothing, and our adapter's own
message stood in its place. The provider's words are repeated only where it gave some. A failure it explained nothing
about (`provider error`, a bare status, a reply we couldn't read) is said as only that it answered with an error
(`provider_wait_failed`, `run.provider_failed`), in the reader's language. The run's record and its steps keep the
message as it came.

## Addendum 2026-12-04: with every model marked out of quota, each is asked once

With every model of the key marked out of quota, a new message asked one and went back to waiting "until Saturday",
though another had come back a minute later. The memory of a spent quota is a guess about the next hour, and a refused
call costs nothing but the call.

- An "Automático" run (or a fixed model the key lacks) with nothing free and nothing only passing out left now asks the
  models marked out of a quota that renews, the soonest renewal first (`modelsRenewing`), each once per attempt, until
  one answers. Never one the key doesn't offer.
- This replaces, in the addendum on a run waiting for a renewal, "it costs one refused call per message": while every
  quota is really spent, a message costs one per model that may renew.

## Addendum 2026-12-04: "Automático"'s own pick has a longer deadline

Only a stand-in had a deadline for its first output, so a pick that took the call and said nothing would hold the run
with only "writing" for as long as the connection lasted.

- "Automático"'s own pick now has `PICK_FIRST_OUTPUT_MS` (180 seconds) to produce its first output, twice a stand-in's:
  it may be at its largest size, and Gemini sends nothing while it thinks. This replaces "No deadline for
  'Automático''s own pick" above.
- Only while another model of the same key may still answer. Cut, it is set aside as overloaded and the run goes to
  the sibling, as a silent stand-in does. A model a person chose, the house AI and a reply already started are never
  cut.
- The 4 minutes 26 seconds a self-hosted test measured before its first notice were not this: the calls failed fast
  and were tried again on the same model, with the job's backoff (5 s, 30 s, 2 min), before the swap and the silent
  stand-in. The third of those calls read "provider error" and swapped nothing: a Gemini failure inside the stream
  carries no HTTP status, so it reads as no cause. That is left as it is.

## Addendum 2026-12-05: a reply that breaks off with no status is the provider unavailable

The 4 minutes 26 seconds of the earlier test had one cause left: a Gemini failure inside the stream carries no HTTP
status, read as no cause, and the same model was asked again after 5 s, 30 s and 2 min. Every adapter had the same gap.
This replaces "That is left as it is" in the addendum on the pick's deadline.

- A reply that breaks off after the provider took the call, with no status of its own, is `ProviderError.dropped`: the
  connection cut or reset, a stream that ends early or garbled, the provider's own server failing inside it (an error
  event or a failed reply). Retryable, and its cause is the provider down (`providerCause`), in the notes and run
  reasons too. On Gemini, OpenAI, Anthropic and the Anthropic-compatible plans, OpenRouter and a workspace's endpoint.
- Not marked: a refusal the stream names (a code, a status, a rate limit), a tool call the model sampled wrong, a call
  the person or the deadline aborted, and a connection that never reached the provider ("could not reach provider").
- For "Automático" it counts as a 503: the model is set aside and the same run goes to a sibling at once
  (`actingCause`). For a model a person chose it reads as its status and words alone did before: one that names nothing
  is only tried again (no backup, no sibling, nothing held against the model), and one that already read as the provider
  unavailable (Claude's `overloaded_error`) still does.
- Two more things the gap hid: a connection reset on OpenRouter or a workspace's endpoint ended the run at once, and an
  OpenAI stream that just ended was taken as a whole reply. Both are now tried again. So is Claude's `api_error` or
  `overloaded_error` inside a stream, which ended the run when nothing stood in.
- What had streamed follows the rule a failure mid-reply already had on an API model: it was only the live draft, never
  posted nor kept in the transcript. The next call, a sibling's or the retry's, writes its draft in the same place, and
  only the final reply is posted, once. Tool calls already done stay done. A new reply too short to draft leaves the
  broken draft on screen until the posted one takes its place.

## Addendum 2026-12-10: OpenCode's free models stand in for each other

A person on OpenCode's free tier, who can't pay for a model, picked one of its free models; when that model reached its
free limit the agent stopped and waited for it, while a dozen other free models on the same computer had room. The rule
above (a fixed model gives way only when the key lacks it) is about not changing what a person pays for or chose; here
nothing is paid either way.

- A turn on one of OpenCode's free models (`isOpencodeFreeModel`; with no model chosen on the free tier, the CLI's
  default `OPENCODE_DEFAULT_MODEL`) refused with `plan_limit` puts that model aside for this computer and account
  (`noteSpentFreeModel` in `packages/engine/src/free-model-rotation.ts`): until the reset the refusal names, else
  `MODEL_LIMIT_HOLD_MS`. In memory, as the other model holds: after a restart one refused turn teaches it again.
- The same run goes on at once on the next free model the computer's CLI listed (`freeModelsOn`, else
  `OPENCODE_FREE_MODELS`), in the list's order after the one refused (`nextFreeModel`), whether the person chose the
  model or not. A turn cut after it worked goes on there too, told what it already did, as when an account hands over.
- While the person's pick is held, the next runs start on the stand-in; once it is free again (its reset, or a turn on
  it going through, `forgetSpentFreeModel`) it answers again. Nothing about the agent is changed.
- The reply says so under it, naming both free models (`meta.modelStandIn` with `free`, `chat.modelStandIn.free`), and
  offers no "use it for all": the person's pick stays theirs.
- With every free model held the run waits as before; each is tried once on the way.
- Not covered: a key's paid models, and "Automático" on a key, which keep `autoPlanModel`'s rule (never onto a free
  model, which may train on what it is sent).

## Addendum 2026-12-15: a free model's limit is never its account's

The addendum of 2026-12-10 worked inside one run and no further. The runner says `limit` before it says `plan_limit`, and
on `limit` the engine marked the whole sign-in (the computer's own OpenCode, or a key on "Automático") at its plan's
limit. Every later turn on it was then refused without asking OpenCode, so a person who picked another free model, with
room, still read that the plan was at its limit. On a key, a chosen free model's stored limit held the next run before
its turn too, where nothing looked for another one. And the owner's alert, each time a screen asked for it, marked the
account again as of now: a limit with no known reset never ran out.

- A free model's limit is kept in one place, `free-model-rotation.ts`, never as its account's (`notePlanLimit`). OpenCode
  holds a turn on a free model only when every free model of the computer is spent and the turn's own is one of them
  (`freeTierLimit`, read by `planLimitOf` and `limitFor`): a model nobody saw refused is always asked.
- A key's stored limits of its free models (`PlanUsage.models`) choose the stand-in before the turn instead of refusing
  it, so the choice survives a restart.
- "Automático" on a key refused in the free models' words ("Free usage limit reached…", `isFreeRefusal`) was running on
  them already, so the next free one takes the turn (`noteAutoOnFree`, `freeModelNow`). A Go plan's refusal keeps
  `autoPlanModel`'s rule: never onto a free model, which may train on what it is sent.
- With every free model spent the refusal is the sign-in's (no `scope`): the run waits for OpenCode, a backup account may
  take it and its owner sees the alert. Picking another free model wakes the waiting run, which answers with it.
- An alert counts a limit as seen when the plan refused (`planLimitSeenAt`), not when a run found it still kept, and
  never marks an OpenCode key's account: a limit with no known reset is asked again after `UNKNOWN_LIMIT_MS`, for every
  brain.
- The card that says the right hand has no AI counts only since the person last changed theirs: a new failure after a
  switch is explained, not silent for six hours.

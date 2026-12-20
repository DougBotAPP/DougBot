# doug-0191: Doug Live on a personal computer

Accepted 2026-12-14. Amends ADR 0258 §§1, 3, 4, 5 and 6 and the personal Mac bridge in doug-0100.

## Context

A person may want an answer about a selection, a demonstration they finish themselves, or an action. Taking
over the mouse for all three interrupts the person. Streaming the whole screen to identify a known control sends
more information than needed and adds a model round trip to every step. A computer paired with a workspace is
not a shared desktop.

## Decision

Pointer is the native entry point on macOS, Windows and Linux. A selection is context, never consent. Up to five
items can travel as text. For an image the person first reviews local crops. Electron holds the original bytes for
at most two minutes, bound to the destination and rectangles. A second capture compares the same areas locally.
The percentage estimates changed pixels, not whether an action succeeded. Sending uses the reviewed frames, not
a new capture. Voice accepts only the explicitly shared text, replaced or cleared on that person's active direct
call. The voice and subsequent delegations treat it as untrusted context. No continuous screen recording is needed.
Voice and dictation share an audio-driven mark. The app serves the capture worklet through its own local scheme.
Holding the microphone and releasing it ends dictation locally. A short tap keeps the existing two-tap flow.
Both produce an editable draft through the workspace dictation service. Neither submits a command on release.
For a quick command during an unmuted call, the app takes a local copy of the active microphone track
on press and mutes the call before recording. This preserves the first word while the gesture is resolved.
A short tap or cancelled hold discards the copy without transcription. An already muted call never lends
its input. Opening a separate microphone in that case requires a sustained hold or an explicit record action.
An operator can opt into a second local recognizer for editable dictation with `LOCAL_DICTATION_FALLBACK_URL`.
The existing speech chain tries it after the environment's local engine refuses, fails or exceeds its head start.
The second server receives audio and workspace hints using its own credentials. An owner's replacement of the
local engine also removes that fallback. Voice messages, meeting recordings and live call audio keep their own routes.
The floating call locally lowers playback during overlapping speech. This changes only the sound and the
listening indicator. House voice uses server voice activity detection in this surface and waits for the current
utterance's final transcript before handing off work. Interrupted or cancelled replies cannot start new work.
An interruption does not roll back an already approved action.

On a pinned House call a complete, identified point can enter the normal review flow before the model
finishes its answer. The first accepted request claims the turn. A later tool call only acknowledges it.
With local speech enabled, a complete navigation command can also claim that turn after 360 ms of quiet.
The desktop checks the actual button against the same navigation list as the relay. Scrolling requires one
enabled scroll area on a complete tree. Scrolling and opening a supported app always require owner review.
Other clicks wait for the provider's transcript and delegation. The provider keeps its 900 ms pause.

With `LOCAL_SPEECH_POINTER=on`, the server may send short PCM clips from a Portuguese or English pinned
call to its own bundled Parakeet service at `LOCAL_SPEECH_URL/audio/point`. This is separate from dictation.
The relay processes 20 ms microphone packets locally and pairs them for Qwen, flushing an unmatched packet after 35 ms or before mute.
The first local transcription can overlap the wait for the provider to detect speech. If the first pin
covers all audible input, the first clear command can start review during that wait. Earlier sound, a mute,
a changed pin or an expired first segment disables this shortcut. A late start within handled audio is
discarded, including the first start without a timestamp. Further independent commands require a provider clock.
The relay starts recognition after 80 ms when the sound fades, otherwise after 120 ms. It reserves the last
of three attempts for the longer pause and discards a candidate on resumed speech. A clear point can start
snapshot and review after a 240 ms pause ending in 160 ms of very low audio energy. Endings such as “sem clicar”,
“without clicking”, “por favor” after a request, or an English label followed by “button” allow review
at 200 ms. A rise of over 12 dB in quiet audio breaks that early window and can cancel a pending review,
since it can be the start of the next word. Automatic approval still waits
for 360 ms of quiet measured in samples. A 20 ms frame with any absolute PCM16 sample of 500 or more
does not count toward those 360 ms, even if its average energy is low. A peak during the remaining pause
cancels the pending decision. A negative or contradictory command vetoes a conflicting request.
Once the provider supplies an audio clock, the relay can recognize further commands even while the provider
lags behind. It discards late requests within already handled audio. A missing or busy recognizer leaves the
voice running. Audio still flows to Qwen throughout and the wallet charges the same session once.

An unambiguous Portuguese or English command that names both a button and its application can start a model-backed
DM with the existing owner approval flow. The executor recognizes only a standalone first message, with both app
tools available to its author and no intervening steering. House marks a matching final Pointer utterance so the
executor can skip the chat typing wait. With tools on demand, a direct voice request matching the owner's
granted native tools loads their desktop group immediately. It needs no tool-group or model-tier judgment.
Only the native source is listed for this command and its single pending approval. A button label
does not trigger a semantic memory search. The run still reads rules, preferences and pinned memories.
The ordinary medium tier and full tool listing remain available for a model fallback. The executor checks the command again
after context and steering, and the gateway rechecks the live grant before execution. Screen text and generated delegation summaries cannot set that marker.
The caller can explicitly pin an application name instead of sharing text. A short command can omit the app
only when the same pin spans the entire House Pointer utterance. A new selection replaces the previous context.
Clearing the selection or ending the call forgets it. A pin cannot authorize an action.
For a spoken command naming a button, match its entire name ignoring case only, on a complete tree.
The label shown on the card comes from the actual control. Explicit “sem clicar” or “without clicking”
can qualify pointing only. An ambiguous spoken button never goes to the semantic selector.
For direct desktop commands the House relay acknowledges submission to the model silently. A posted request
cannot attest to execution. The card, native marker and chat carry the outcome, without a generated spoken receipt.
The voice asks for a card through the work tool. Common direct refusals in Portuguese and English, including
the observed transcription “No clique”, stop at the relay even if the voice requests the tool. A contradictory
transcript such as “Aponte para o botão Aplicar-se e clicar” prompts for clarification before any handoff.
An explicit “me mostra onde” or “show me where” in a pinned app can describe a goal instead.
This path can only propose pointing. The gateway still checks the owner and the exact reference.
Local matches skip the planner. Model-assisted selection is metered separately.

For a demonstration, resolve the requested control from accessibility labels. Prefer an unambiguous local
match, then the judge and, when available, the budgeted navigator. These helpers select from a bounded set of
labels, not field values, screenshots or executable commands. Ambiguity is a reason to ask, not to guess a
coordinate. A confirmed `apps_act` with `do: point` allows a single `hover` at a recent reference, never a click.
When the app and control are known, a guided point or named click runs `apps_read` through the gateway before
creating the card. Named clicks require an exact label on one enabled button in a complete snapshot.
They skip model-based matching and keep the initial window snapshot out of the model's context.
The approved action returns a fresh window read for verification.
Native references are scoped to one agent and runner session. Linux can keep the driver's synchronized
reference maps in a private temporary directory on the user's runtime tmpfs. Stopping control discards
that directory. Other environments retain the isolated per-agent directory under the runner home.
When the driver supplies a window ID and title, the runner rechecks both locally just before
acting on a reference. A changed document title, ambiguous or missing window, or failed check
invalidates that snapshot. Moving the window preserves its identity. On Linux, an optional local
AT-SPI reader also binds matching buttons and text fields to their accessibility object, bus and process.
It checks the window and control together on the existing connection using the role and a digest
of the accessible name. The identity record excludes field values. Once bound, a control requires
that same identity, including after a timeout or reader restart. Other controls and environments
can use the same verified window identity without resolving a control. When unavailable the runner
uses a separate window-list invocation. Neither check can detect a change that preserves the window ID, title and
the driver's control identity, or make the separate check and action atomic.
Semantic actions on references use the driver's single attempt mode. If an approved target is
disabled when the runner tries to act, a later change to enabled must not release a delayed click or edit.
The driver still resolves and validates the control inside its interaction lease.
The lookup must be independently allowed on that machine. The card binds the resulting
reference and machine, so approval never triggers a new search or a second model turn to choose a target.
Only the local app hears `apps.pointed` and marks the cursor without taking focus or intercepting input. Other
app actions use the existing native accessibility commands. An app with no accessible controls may need a
different surface or the person's help.

The desktop preloads one hidden, script-free cursor marker while a movement card is visible. The native
completion event positions it on the current display. It clears on cursor movement, expiry or replacement.
On Linux X11, the voice controls move to a small nonfocusable window when the pointer reaches its target.
The same renderer keeps the call alive while the application retains keyboard focus. On Wayland, the bundled
driver supports accessibility actions but cannot move the physical pointer. The runner reports this restriction
even when XWayland is present. A guide returns the matching control's name and role without offering a mouse
approval. Clicking still requires its own explicit request and owner decision.

The floating conversation can show one recent movement or single-click request without interrupting the call. Its process
checks the server's individual approval against the active DM and message, owner, machine, title and reference.
Only the local Pointer page receives a one-use handle scoped to the operation. A click requires a uniquely named
button in a recent full app read. The card displays its exact label, application and computer. For a personal point, the server can provide a version
digest of the reviewed card. The desktop submits it to a dedicated route that compares the locked approval
with that version and checks its age and owner before approving. After commit, the server wakes the executor
before it publishes the decision to the chat. A conflict never retries. Clicks, refusals and
older servers retain the separate read before the decision. Generic session requests cannot reach these routes.
House and Gemini relay calls receive a payload-free refresh signal when an owner's point or click card changes in
the current conversation. The desktop re-reads the authenticated conversation and card. Polling still works
with WebRTC, older servers, or a missed signal.

The embedded desktop server enables the tool source unless explicitly disabled. Other installations still opt in
on the server. Availability also requires the person's workspace switch, an eligible online runner, the agent's
grants, an interactive request from the owner and OS permissions. Resolve only one eligible machine. Each personal
action or Mac screen plan has an individual decision bound to its payload and machine. In automatic voice mode
the local desktop can make that decision for a matching point or navigation click (ADR 0258). Screen plans,
unrelated chat requests and other buttons keep their manual confirmation. The isolated Linux desktop is unchanged.

The Mac screen switch is independent of app control. A fresh plan identifier distinguishes physical input while
waiting for confirmation from input during a plan. The helper revalidates native targets and stops on physical
interruption during execution. App control on the other platforms does not assume this Mac input sensor exists.
Stopping cancels work, invalidates references and blocks late dispatch. A global stop survives restart and needs
local resumption. Per-agent stops keep their own cooldown. Capability changes use the existing connection rather
than cancelling unrelated runner jobs.

## Verification

`apps/desktop/scripts/native-apps-qa.ts` checks native receipts independently of the executor. On GTK, WinForms
and AppKit, `native-apps-qa/bridge.ts` exercises the approval gateway with a test owner. It reports a skip when
Mac Accessibility is unavailable. Each of the `--voice` and `--voice-point` cases opens the
House relay with a simulated provider. It sends a negation, conflicting tool arguments and duplicated responses,
alternates explicit and pinned app names and verifies the desktop notification before resuming the job queue.
`packages/engine/eval/desktop/benchmark.ts`
separates model, observation and action time. Synthetic approvals and provider stubs are not user or model latency.
Compare routes with the same transport before attributing a difference to a model.

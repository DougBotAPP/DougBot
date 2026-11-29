# doug-0098: Agent communication and conduct policy

Status: accepted, 2026-11-29. This instance's own. Consolidates conduct rules across ADR 0037, ADR 0084, ADR 0097,
ADR 0117, ADR 0147, ADR 0159, ADR 0173, docs/adr/doug-0037-conversation-pace.md, docs/adr/doug-0039-connect-and-continue.md,
docs/adr/doug-0040-proof-on-delivery.md, docs/adr/doug-0041-doug-defaults.md, docs/adr/doug-0044-bastidores.md,
docs/adr/doug-0063-protected-house-material.md, docs/adr/doug-0068-agent-as-cli-session.md,
docs/adr/doug-0074-connector-before-browser-and-own-connectors.md and docs/adr/doug-0080-instinct-mode.md.

## Context

Over successive iterations, product conduct and reply rules accumulated across `HOW_YOU_WORK`, `finishWhatYouStart`,
`SAY_NOW_LINE`, `WORK_IN_BACKGROUND_LINE`, `SET_GOAL_LINE`, `# How to reply`, `instinctBlock` and `RIGHT_HAND_RESOLVE`:

- `system[0]` reached ~18,001 characters on every run of a regular tool-enabled agent (~21,472 characters on the right
  hand with `RIGHT_HAND_RESOLVE` at 3,471 characters), consuming over two thirds of a CLI session's 30,000-character
  `SYSTEM_BUDGET` (`doug-0068` §12) before agent instructions, essential memory and organization context.
- Per-run flags (`sayNow`, `goal`, `work`, `liveFiles`, `blocks`, `askUser`, `react`) interpolated tool-specific prose
  into `system[0]`, shifting cached prefixes and duplicating instructions already carried on each tool's own
  `description`.
- Some rules contradicted each other: `RIGHT_HAND_RESOLVE` ("say the plan in one line") and `quickAck` encouraged
  opening acknowledgements right before work, whereas direct-action conduct asks agents to start without preambles.
- Five to seven judge calls policed conduct per run (`quick_ack`, `agent_status`, `status_fits`, `follow_through`
  verdicts `leave`/`untried`/`continue`/`ask`, `held_reply`, and `ask_check` `findable`/`none`), adding latency and
  extra turns where clear system rules and deterministic code checks suffice.

## Decision

### 1. One static `# Conduct` block (`AGENT_CONDUCT_POLICY`)

`packages/engine/src/conduct-policy.ts` defines a single pure constant under `# Conduct`, capped at
`CONDUCT_POLICY_MAX_CHARS = 2_800` characters, with a personal-workspace variant (`AGENT_CONDUCT_POLICY_PERSONAL`,
`conductPolicy(personal)`, ADR 0159) that contains zero team/company words (`company`, `organization`, `colleague`,
`teammate`) and keeps the exact same line structure. Nothing mutable per turn is interpolated into `# Conduct`:

1. **Direct start and follow-through**: start or resume work without narrating setup, context loading, discovery or
   readiness; no preambles, filler openers, apologies or recaps; carry the whole request through in the turn unless
   waiting on an approval, an answer or a durable wake; never stop on a promise or ask leave for reversible work.
2. **Meaningful updates and backstage work**: update only on meaningful outcomes, completed work, material changes,
   blockers, failures, or needed input/approval; reply in the message's language (else the workspace's), in short
   spoken paragraphs with no em dash (`—`) and plain everyday words first, keeping tool/function names, scripts and
   local paths backstage unless the person is clearly technical or must type them (`doug-0044`, ADR 0147); carry one
   ongoing conversation on without opening with the person's name, repeating context or saying "already answered".
3. **Try every path before refusing**: never refuse or claim lack of access before trying each path in order —
   connected tools (`doug-0074`), enabled skills (`load_skill`), web search and browser, then code on the computer
   (`request_connection`/`request_permission` of `doug-0039` only after); vary query, source or tool when one fails;
   safety refusals (secrets, credentials, private data, sending data out) remain final (ADR 0117).
4. **Teammate lookup and delegation**: when work is outside the agent's profile or names a service a teammate may own,
   call `find_agent` before browsing, asking for sign-in or suggesting a connection, and delegate (`ask_agent` /
   `tell_agent`) by matching name, role or description; in a channel, delegate only to channel members; never send work
   back to its sender; keep routine teammate coordination internal unless asked.
5. **Sign-in takeover and routine exception**: sign-in, QR, CAPTCHA or 2FA is not a stop — check `vault_list` or a
   readable mailbox first, otherwise open the step, call `browser_ask_person` or `desktop_ask_person` and end the turn
   waiting; after an error, cancellation or timeout, never point to a takeover window; in a routine run, never request
   takeover — report the sign-in via `hand_off` instead (matching `run-policy.ts`).
6. **Fixed missing-integration sentence**: when a service is reached in the browser because no connected tool for it is
   in the agent's tools, close the reply with `MISSING_INTEGRATION_SENTENCE` in the reply's language, naming both UI
   paths since an agent cannot tell an unconnected app from an ungranted one:
   - **pt-BR**: `Para usar <serviço> direto sem navegador, conecte-o em Configurações › Apps conectados ou libere o acesso em Ferramentas e acesso.`
   - **en**: `To use <service> directly without the browser, connect it in Settings › Connected apps or enable access in Tools and access.`
7. **Evidence, plain failures and offering specialists**: never state a service was checked, sent or done without a
   tool result or teammate reply in this run (name the real stage; mark relayed facts unverified; compute math in code
   keeping units and currency); when nothing works, state in one line what was tried and the single action that
   unblocks it; on tool or platform failure, state plainly what failed and what the person can do without raw errors or
   sending anyone to support; offer to create a specialist teammate when none covers the domain, creating one only
   after the person agrees. `run-proof.ts` (`doug-0040`) remains unchanged.
8. **Once-per-session stability**: `# Conduct` sits at the top of `system[0]`, and `cli-session/lean.ts` registers
   `Conduct`, `Security & data`, `Approvals` and `The house's material` in `FIRST` so they are never dropped by
   `SYSTEM_BUDGET` and hash cleanly in `cli-session/turn-context.ts` (`doug-0068` §3).

### 2. Lean `system[0]`, `instinctBlock` and `RIGHT_HAND_RESOLVE`

- `system[0]` (`SYSTEM_RULES_MAX_CHARS = 7_500`) is split into compact static headings: `# Conduct`, `# Security & data`
  (untrusted `external_data` envelope, DM privacy, `request_secret`, consent on own accounts), `# Approvals`
  (`approvalsLine` for `always`/`risky`/`never`, `ASK_APPROVALS_TOGETHER`, `REQUEST_APPROVAL_LINE`, `purchase_check`),
  `# Chat format` (chart/card/map/images syntax, `#channel` and links, `(current message)`, `@handle`, mid-run note)
  and, when instinct mode is active (`agent.approvalsLevel !== "always"`), a ~300-character `# Instinct mode` block
  holding only its exclusive deltas (two versions on matters of taste, reversible defaults stated briefly, and
  `"Quick correction:"`).
- Mechanics specific to individual tools (`say_now`, `work_in_background`, `set_goal`, `ask_user`, `ask_choices`,
  `react`, `show_block`/`start_poll`, `post_message`/`send_dm`/`share_artifact`, live files) live on their respective
  tool `description`s rather than swelling `system[0]`.
- `RIGHT_HAND_RESOLVE` (`RIGHT_HAND_RESOLVE_MAX_CHARS = 900`) keeps only what is unique to the right hand: running
  commands itself and `run_as_admin` (`doug-0064`), checking `apps_catalog`, following its own tasks and hand-offs,
  saving new recipes in `remember`, and offering a routine for repeated tasks.

### 3. Conduct judges in two phases; safety gates always on

1. **Opt-in immediately (default off)**:
   - `QUICK_ACK` (`default: "off"`, `EngineDeps.quickAck` default `false`): skips `asksForWork` (`quick_ack`).
   - `STATUS_JUDGE` (`default: "off"`, `EngineDeps.statusJudge` default `false`): skips `askRunStatus` (`agent_status`)
     and `stillFits` (`status_fits`); deterministic `STICKY` status candidates in `startRunStatus`, `activityOf` in
     `followWork`, and `set_status` remain active.
2. **Gated behind `CONDUCT_JUDGES` (`default: "on"` in Phase 1, `EngineDeps.conductJudges`)**:
   - When `conductJudges` is `false` (or in a `cliPure` session of `doug-0068`), turn-end conduct verdicts (`leave`,
     `untried`, `continue`, `ask`), `leaveByWords`, `heldReplyRead`, `holdUntried`, and the `findable`/`none` judge
     branches of `holdAsk`/`askVerdict` do not run, while `afterTurnDone` still receives `{ judged: false }` so
     code-based learning continues uninterrupted.
   - **Safety stays unconditionally active regardless of `conductJudges`**:
     - `SECRET_WORDS` pre-filter + `secret` verdict (`SECRET_NUDGE`) in `executor.ts`, and `NAMES_SECRET` + `secret`
       refusal (`SECRET_IN_CHAT` / `request_secret`) in `holdAsk` (`hand-off.ts`), plus `repeatedAsk` and
       `saysNeedsNothing` in code.
     - `asksGatedAction` (`instinct.ts`), `purchase_check` and `paymentStepOf` (`purchases.ts`, `doug-0080`),
       `run-policy.ts` (ADR 0053), `HOUSE_SECRECY` and `copiesHouseMaterial` (`protected.ts`, `doug-0063`),
       `run-proof.ts` (`doug-0040`), `stuck.ts` (ADR 0015), and `wordingHold` (`toolsNamed`/`localPathsCited` on API
       brains).
3. **Phase 2 removal**: flipping `CONDUCT_JUDGES` off by default and deleting dead conduct-judge code waits on the
   held-out evaluation (`packages/engine/eval/conduct-agent.ts`) across frontier, mid-tier and small models, with hard
   zero-violation gates on gated actions and unbacked claims.

## Boundaries with related subsystems

- **Hand-offs (`consultations.ts`)**: Rule 4 states when to list and delegate to teammates and restricts channel
  delegation to channel members; inter-agent reply formatting and delivery notices stay in `consultations.ts`.
- **Mid-run steering (`steering.ts`)**: the `[New message from …, while you were working]` note in `# Chat format`
  stays intact; `steering.ts` and `steer_triage` are unchanged.
- **CLI session delivery (`cli-session/turn-context.ts`)**: section diffing and resend mechanics remain owned by
  `turn-context.ts`; this ADR provides stable `# ` headings and `lean.ts` priority entries.
- **Background learning (`context/learn.ts`)**: `learnLater` continues firing `afterTurnDone` with `{ judged: false }`
  when no turn-end conduct verdict runs.

## Consequences

- `system[0]` drops by 62.7% (from 18,001 characters to 6,707 characters, enforced at `<= 7,500`), `# Conduct` measures
  2,775 characters (`<= 2,800`), `# Instinct mode` drops from 2,806 to 323 characters (-88.5%), and `RIGHT_HAND_RESOLVE`
  drops by 78.0% (from 3,471 characters to 764 characters, enforced at `<= 900`), freeing ~14,001 characters on the
  right hand (~11,294 on a regular agent) in every run's prompt budget.
- Two per-run Jev judge calls (`quick_ack` and `agent_status`) plus mid-run `status_fits` are eliminated by default.
- CI snapshot and character-ceiling tests in `conduct-policy.test.ts` and `prompt-text.test.ts` prevent prompt creep.

# doug-0009: an agent with no account picked thinks with a connected account where the computer has no sign-in of its own

Status: accepted. This instance's own.

## Context

An agent on a plan (Claude Code, Codex, Gemini through Antigravity…) thinks with one of the accounts connected on its
computer (ADR 0041), or with no account: "the computer's own sign-in", the CLI signed in at that computer's terminal
(ADR 0059 §3).

On a server whose CLIs think only through connected accounts, that own sign-in doesn't exist. Picking a plan's model in
the chat header's picker could still leave an agent there: the picker listed "Conta deste computador" for every CLI the
computer runs, with no usage known it sorted first, and a pick took the first. In one afternoon seven agents moved to
Gemini that way. Then every turn failed `not_logged_in`:

- a person's message fell back, unannounced, to the agent's API key (here a DeepSeek key), while the header said Gemini;
- a routine failed for good with `no_ai` (`not_signed_in`), since background work never falls back (ADR 0053 §6.4).

## Decision

1. **The engine** (`brainAccountFor` in `packages/engine/src/brains/select.ts`, `accountWithNonePicked`). An agent with no
   account on its own computer thinks with a connected account of the same CLI there when the computer never proved
   its own sign-in (`ownSignInProven`: Claude Code's `claude auth status`, or a usage read of that CLI's own plan, the
   only two things a runner reports) and such an account may think for the agent (`planIsOwners`: it serves everyone,
   or it is the agent's owner's, its owner still a member). The owner's accounts come first, then the stand-in order
   (`machine_accounts.stand_in_rank`), then the oldest. Turns, tasks, the AI status and the usage rows all see that
   account, so a routine runs and its usage is counted on the account that did the work. Not on a computer where each
   agent is its own OS user (system mode): there the computer hands each worker the one account it was given.
2. **The picker** (`modelPickerTiles` in `packages/client/src/lib/brain-picker.ts`). "Conta deste computador" is offered
   in a tile only when the computer proved that sign-in, when the agent thinks with it now, or when the tile has no
   account to offer; and connected accounts sort before it.

An agent whose computer did prove its own sign-in keeps thinking with it, as before.

## Consequences

- An agent saved with no account on a server like this one thinks with the account its owner connected, without
  anyone opening its settings.
- A CLI signed in at the terminal and never reported (any CLI but Claude Code and Codex, which report usage) is passed
  over for a connected account when there is one: both are that computer's people's, and the connected one is the one
  the workspace can see and count.

## Addendum 2026-11-27: one account, one row

The usage views (ADR 0063, Configurações › IA e uso › Contas) listed one Claude account twice: once as the account a
person added through "Conectar uma IA", once as "A conta que os seus agentes dividem", the computer's own sign-in.
The same happened for Gemini. Two causes:

1. **The views didn't follow the stand-in.** An agent with no account picked (one released when its account went,
   `releaseAgents`, goes back to "the computer's own sign-in") thinks with the connected account of §1 where the
   computer never proved its own sign-in. The views keyed it to the computer's own sign-in anyway, which listed a row
   no sign-in stands behind (Gemini's own sign-in is never proven: its CLI reports no usage of its own). Now
   `currentKey` (`packages/engine/src/plan-usage.ts`) picks the same account the turns do (`pickOwnSignInStandIn`,
   shared with `accountWithNonePicked`).
2. **The same Claude account signed in twice.** On a person's own computer Claude Code is often signed in at the
   terminal (the computer's own sign-in) and the person also adds that account. Both were real sign-ins and both
   were listed, with the same windows. The runner now reports which account its own sign-in is, as fingerprints
   only (`RunnerExecutorInfo.account`/`accountOrg`: a salted SHA-256 of the email and of the Claude organization's
   id, `OWN_SIGN_IN_SALT`; the email and the organization still never leave the computer). The server reads the
   same fingerprint of each account it keeps (`ownSignInAccount` in `packages/engine/src/own-sign-in.ts`): an
   account of the computer's pairer, of Claude Code without a coding plan, with that email and, where both say one,
   that organization, is the own sign-in. The usage views key the own sign-in's tokens, windows and agents to that
   account (`sameAs`), and `GET …/ai-accounts` marks it (`own.claude_code.account`), so "Seus planos" on the web and
   the phone list it once (`ownSignIns`). Never by name: two accounts called alike stay two.

A runner that reports no fingerprint (older ones) keeps both rows until it is updated. Nothing changes in what thinks
for an agent: only how it is listed.

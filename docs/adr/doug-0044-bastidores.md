# doug-0044: Technical work stays backstage

Status: accepted. This instance's own. 2026-11-20. Builds on ADR 0029 (missions and their command cards), ADR 0053 §3
and its addendum of 2026-11-19 (the command policy, a run outside a mission refused only for obvious harm), ADR 0015
(approvals), ADR 0173 (each agent's approvals level) and ADR 0182 (approvals keep their order).

## Context

The people this instance is for run small and medium companies and agencies; most of them aren't technical. An agent
here does a lot of its work on its own computer: it runs a bit of Python to read a spreadsheet, installs a library to
resize pictures, writes files in its folder. When that work needed a person, the person got a card in the chat such as
"Claude Code wants to run: `python3 -c "import pandas …"`", with Aprovar and Recusar. They can't judge it, so they
either approve everything without reading or stop the work. Neither protects anything, and both teach people that
cards are noise, which weakens the cards that matter (a message to a client, a payment, a deploy).

Reading the paths that decide a command showed where those cards still came from:

- A run outside a mission already decides its commands backstage at the default level (ADR 0053 §3, addendum
  2026-11-19): `runPermissionPrompt` allows everything but obvious harm (`badActorReason`). Inline code included.
- A mission's commands go through `handlePermissionPrompt`. With the default autonomy, `low_risk_auto`, code
  (`forbiddenReason`) refuses to let the judge allow inline code, a shell script, a global install or anything it
  can't read plainly, and everything else the judge doesn't rate as low risk (or when it is slow) becomes a card. With
  `never`, inline code was still kept for a person. So `python3 -c` in a mission was always a card.
- `ASK_IN_CHAT` and `ASK_AGAIN` (the refusal that tells the agent to ask with `run_code` and a `why`) are only said for
  the deny list (merges, deploys, rollbacks, publishing, `gh api`) and for pushes the computer holds: changes that do
  reach the person or the company.
- The prompt told the agent which actions wait for approval, but nothing told it that work on its own computer never
  does, nor to talk about results instead of commands.

## Decision

**A person approves only what changes something for them.** Sending something out (an email, a WhatsApp message, a
post, a message to a client), spending money, connecting a new app, deleting or changing something of the person's or
the company's (in a connected app, the Drive, tasks), giving someone access, and the sensitive actions that already ask
(merge, deploy, rollback). Those keep their cards, decided as before by the Tool Gateway and the command policy's deny
list.

**The agent's own work on its computer is decided backstage.** `backstageVerdict` (`packages/adapters/src/
command-policy.ts`) reads a call the way the rest of the policy does, and answers one of three things:

- **allow**: running code or a script (Python, Node, Ruby, Perl, PHP, a shell script; inline code included), installing
  a library into its project or its own user (`pip install`, `npm install`, `uv`, `cargo`…), building and testing
  (a package script only when its name says so: `build`, `test`, `lint`, `dev` and their kin),
  git in its checkout (pushes are read apart, as before), plain reads, and making and changing files inside its
  folders (or `/tmp`), with Claude Code's edit tools too.
- **deny, with what to do instead**: real danger. Reading secrets; everything `badActorReason` names (more rights,
  the system, wiping, the proxy and firewall, the runner, another user's files, a shell handed to another machine,
  code hidden by encoding); writes or deletes outside its folders; `ssh`, `scp`, `rsync` and `nc` to another
  machine; installs for the whole computer (`-g`, `--global`, `--break-system-packages`); system services and the
  person's own git settings. The message says why, what to do instead, that the rest
  of the work runs without asking, and that it is not to be turned into a question for the person. It never names
  `run_code` nor "ask them", so `heldForPerson` reads it as no hold.
- **null**: anything else, which keeps the way it had: a CLI that may reach a service (`gh issue create`, `aws`,
  `npx`/`bunx`, which fetch and run any CLI by name, a deploy's included), a `make` target, a call that sends data out
  (`curl -X POST`), a command it can't read plainly. What a wrapper runs is read as the command it holds, so it can't
  carry a service's CLI past this: a shell's `-c` line, `uv run`/`poetry run`/`pdm run`, `python -m` (other than pip
  and the project's own build and test modules), a tool's own launcher (`node_modules/.bin/…`, `…/bin/…`), a package
  script by any other name (`npm run deploy`), `go run` or `deno run` of a remote package, code piped from elsewhere
  (`curl … | sh`), a `cd` out of its folders, and a media or archive tool given an address or a place outside them. There a mission's judge and card still apply.

`handlePermissionPrompt` asks it after the deny list, outbound keys, secrets, plain reads and the mission's own rules,
and before the judge: an allowed command is recorded in the mission's feed (`command_auto`, reason `backstage`) and the
audit log (`mission.command_auto`), but nothing is posted in the conversation, since technical work never shows there.

**Levels are respected.** The target is the default level, `risky`, and `never`. Where someone chose to be asked for
everything, the old behavior stays:

- an agent whose approvals level is `always` (ADR 0173) gets no backstage verdict: its commands reach the card, as
  before;
- a mission whose autonomy is `always` ("Pedir aprovação de comandos" for every command) likewise;
- the workspace's "approve every command" setting for `run_code` (`sandbox.requireApproval`) is untouched.

Without the runner's scope (where the command runs and its folders) nothing is known to stay in a folder, so there is no
backstage verdict either and the command keeps its old way.

**What the agent is told.** At `risky` and `never`, the approvals line of "# How to reply" carries `BACKSTAGE_WORK`
(`packages/engine/src/context.ts`): work on its own computer never waits for anyone, so it never asks permission for it
in words or with `ask_user`; a refusal says why and what to do instead, so it follows that and carries on, never turning
it into a question; and it tells people what it found or made, and how it checked it in plain words, as proof on
delivery asks (doug-0040, doug-0041), never the technical steps (no commands, scripts, code or paths on its computer),
unless they ask or chose technical replies (ADR 0147). At `always` the line is as it was.

## Consequences and risk

- What the person no longer sees in a mission is the agent's own computer work. The bounds that made those cards feel
  safe stay, and stay hard: the deny list is checked first and never judged; secrets are refused with every tool; the
  agent runs as its own operating-system user (each agent its own user in system mode), so its code can't reach other
  users' files or more rights; `badActorReason` reads inline code, `bash -c` and heredocs loosely, so obvious harm
  hidden in them is still refused; and writes the policy can see must stay in the agent's folders.
- Code can do anything its user can, including open a network connection. A script that sends data somewhere is the
  same risk it already was outside a mission since ADR 0053's addendum of 2026-11-19: the agent's user and proxy bound
  it, and every action that changes something for people goes through tools with their own approvals. A command line
  that visibly sends data (`curl` with a body, an upload) still waits for a person in a mission.
- Fewer cards make the remaining ones meaningful: a card now always means "this changes something for you".
- An agent that would have asked for a dangerous step now hears a refusal with an instruction and carries on; if the
  work truly can't be done without it, it tells the person in plain words what is missing.
- Out of scope here: how an agent's steps show in the chat, and screens.

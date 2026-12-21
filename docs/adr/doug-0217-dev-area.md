# doug-0217: the DEV area

Status: accepted, 2026-12-20. This instance's own. Extends missions (ADR [0029](0029-missions.md),
[0044](0044-mission-worktree.md)) and the GitHub App (ADR [0033](0033-public-github-app.md)).
Code: `packages/engine/src/dev/*`, `apps/server/src/routes/app/dev.ts`, `apps/server/runner/mission-git.ts`,
`packages/client/src/dev/*`, `apps/web/src/pages/DevPage.tsx`, `apps/web/src/components/dev/*`.

## Context

An agent that writes code already works in its own copy of the project, on its own branch (a mission's worktree), but
whoever asked for it saw a conversation. To read the code, see why a check failed, or merge, they left for GitHub, and
to change one number they wrote a message and waited for a run. Tools made for many agents at once show the code and
the branches well and hide what the work looks like running; a chat does the opposite.

## Decision

1. **One page per workspace, DEV**, with everything of a request side by side: the conversation, what runs, the code
   and the pull request. It is a view over missions: it keeps no list, state or permission of its own, and what starts
   in it is a mission like any other. It stands in everyone's rail (addendum
   2026-12-21).
2. **The list speaks of the work, not of git.** Requests by repository, each with one word (Espera você, Trabalhando,
   Check falhou, Pronto), and on top only what waits on the person reading it. The branch is there, second. The word follows the order of the
   panel's next step, and what GitHub said last, whether it would merge included, is kept on the mission: the list, the
   page's head and the button never say two things of one pull request. Folded, and from the start on a tablet, the
   list is a rail of faces with a mark on those that need someone.
   A new request asks for its project and who leads it first. The project's folder goes with the request only for the
   agent that has it, on the computer it was seen on; another agent is told the project's name and finds it.
3. **The folder is read where it is.** `mission.git` (protocol 88) is one operation of the runner with a closed set of
   actions: changes, diff, edit, discard, commit, sync. It takes no command and leaves the mission's folder for
   nothing. A computer that is off, old or still preparing is a state the page says, not an error.
4. **Small changes need no agent.** A number on an added line is dragged, or moved with the arrows, and written only
   while the line still holds what was shown. A comment on a line goes to the agent with the file and the line. Nothing
   is written while the agent is at work in the folder.
5. **GitHub is used as the mission's agent, never beyond it.** Each action asks for the scope that agent holds for its
   own tools (`git.write`, `pr.write`, `pr.merge`, `actions.run`, `issues.read`), and what is missing is said with the
   way to grant it. The commit's author is the agent; a person's email is never written to a repository.
6. **A merge is the person's decision, on the commit they saw.** The number, the head commit and the method go with it
   and GitHub refuses when the branch moved. There is no approval card for it: pressing the button is the approval, and
   the audit log keeps who did it, like every change made here. A review that asked for changes and still stands is said
   in that question, by name.
7. **Services reach the page through GitHub.** Checks of any service show as they are reported, and those of GitHub
   Actions also have their log and can run again. Previews come from GitHub's deployments (Vercel, Netlify, Cloudflare,
   Render and whatever else registers one), so none of them needs a connector. Open issues become requests.
8. **News wakes whoever should act.** A review, a comment or a failed check on a mission's pull request reaches the page
   by the App's webhook and the agent by the mission's conversation. What people wrote on GitHub is outside text to the
   model (`untrustedBlock`).
9. **The terminal is the agents' terminal** (ADR [0058](0058-agent-desktop.md)), opened in the branch's
   folder, for the same people and with the same audit line.

## Who may do what

Reading: who takes part in the mission, an administrator, or who could talk to its agent. Changing the folder or the
pull request: the mission's owner or someone who decides in it, while the mission is open.

## Consequences

- A workspace without GitHub keeps the code, the result and the conversation; the pull request's place says how to
  connect.
- Before the App sends events (a server that is not public, a token instead of the App) the page asks GitHub again
  while it is open.
- The phone's browser shows the four panes one at a time. The phone app keeps the mission's conversation as it was.
- The idea of a cockpit for coding sessions was first proposed here by HelbertMoura (pull request 844). This one is
  built on missions, so it has no second list of sessions to keep in step.

## Addendum 2026-12-20: what a real repository taught

A request was taken from start to merge on a private repository with a real computer and GitHub Actions. Four things
changed:

- **A request brings its project.** Picking a GitHub repository the agent hasn't worked on yet downloads it to the
  computer before the mission starts (`devProject` in `packages/engine/src/dev/project.ts`, `git.sync` into
  `repos/<owner>/<name>`), so nobody types a folder. A download that takes longer than the wait says so
  (`dev.downloading`) and the request can be sent again.
- **"Liberar e começar" gives the agent GitHub.** A new agent holds no connector. When the request's agent lacks GitHub
  and the person manages it, the form says so under the project and its button gives the agent the whole GitHub
  connection in the same press, audited as `agent.access_changed` with the reason `dev_request`.
- **"Enviar" counts only what GitHub lacks.** The branch's commits GitHub already has (`remoteCommits`, from GitHub's
  compare) are never offered again, so a commit someone else pushed doesn't turn the next step into a false push.
- **A check's fix starts from GitHub's branch.** Before the agent is asked to fix a failed check, the server
  fast-forwards its folder to the branch on GitHub, as it does after "Atualizar com main": the computer's permissions
  may refuse the agent's own `git pull`. When the folder has changes of its own, the agent is told to bring the commits
  in first.

## Addendum 2026-12-21: DEV for everyone

DEV was shown only with Modo Dev on, so whoever had never opened that setting could not find it. At the owner's request:

- **It is in everyone's rail**: under "…" by default, on the bar itself, after Tarefas, with the technical mode on
  (`railDefault` in `packages/client/src/lib/rail-pages.ts`). A bar someone arranged keeps its arrangement, with DEV
  under "…" until they put it on the bar. The command menu lists it for everyone too.
- **The two modes have other names.** "Modo Dev" is now "Modo técnico" (Technical mode) and "Modo simples" is
  "Interface simples" (Simple interface), so neither is taken for the DEV page. The choice behind them
  (`chatPrefs.advanced`, doug-0045) and the names in the code stay.
- **A long list opens with a search.** The kit's `Select` with ten options or more (`SEARCH_FROM`) opens as a
  `SearchSelect`, its field focused, accents and capitals ignored: "Quem lidera" in a workspace of thirty agents was a
  list to scroll. An app gives the words through `SelectSearchContext`; with none, the list stays as it was.

## Addendum 2026-12-21 (2): a new request is the first screen

Asking opened a dialog with one agent and a text field, and the page opened on whichever request came first. The idea
in pull request 844 asked for more: choose the project, say who leads, put a team together and say what each one
delivers. At the owner's request:

- **`/org/<org>/dev` with no `?m=` is a new request, open** (`DevHome` in `apps/web/src/components/dev/`): the kit's
  composer with files, pasted or dropped prints and a recording of the screen, then the project, who leads, who
  programs, the autonomy and the conversation it lives in. The requests already made stay in the list beside it. Who
  may not ask for one still lands on the first to look at (`useDevPlace`). What is being written stays while another
  request is looked at, and its words through a sign-in elsewhere (`draft.ts`).
- **A team, and what each delivers.** Up to five colleagues besides the lead (`missions.team`,
  `packages/engine/src/dev/team.ts`), each with a job (a part, tests, review, risks, screens), what it hands back (an
  opinion or code) and, when wanted, a line of instructions. The lead alone writes in the mission's folder: it asks
  each one with `ask_agent` (ADR 0034) and applies what it agrees with, so there is one author to a branch and no
  second way for agents to work together. The server checks that the person may talk to each one and the lead may call
  it before the mission exists.
- **Files go with the request.** They are uploaded to the mission's conversation first and named in the plan's prompt.
- **GitHub, Vercel and Cloudflare are connected from the same screen**, through the flow every connector uses. Vercel
  had been "Em breve" (ADR 0107: it takes only a key): it is now a connector of our own over its REST API with an
  access token (`packages/engine/src/connectors/native/vercel.ts`), reading projects, deployments, build logs and
  domains, with deploying again and putting a deployment in production always asking for approval.

## Addendum 2026-12-21 (3): any AI programs

"Quem programa" offered the coding CLIs the computer had (Claude Code, Codex) and the lead itself, whatever AIs the
workspace had connected. At the owner's request it offers all of them:

- **The same picker as a conversation's** (`MissionAiPicker` over `LabPickerBody`): every plan and account signed in on
  the lead's computer, coding plans included, every API key of the workspace, each one's models and effort, and "+" to
  connect another. It is on the first screen, in "Nova missão", on the plan's card and in the mission's settings, where
  it can be changed until the start.
- **The pick is the mission's alone** (`missions.ai`, `packages/engine/src/mission-ai.ts`), in the shape a routine's own
  AI has and under its rules (doug-0085): who owns or manages the lead picks any plan and account; anyone else, the
  workspace's keys, the lead's own plan, and Claude Code or Codex where they already sign in for that agent. The lead's
  own AI doesn't change, and changing it later leaves the mission's as picked.
- **`executor` follows it.** On Claude Code and Codex, coding plans included, the lead still hands items to separate
  sessions, now on the picked account and model. Any other AI writes the code itself, with its file tools and
  `run_code` in the mission's folder: `start_task` refuses to hand its work to a CLI nobody picked.
- **Nobody picked:** Claude Code where it can sign in for the lead, then the lead's own AI. Before, a mission could
  start on a Claude Code nobody had signed in, and stop at its first turn.
- **A plan lives on its computer.** Moving the mission to another one drops a picked plan, whose account isn't there, and
  the executor alone decides again.

## Addendum 2026-12-21 (4): a folder of the computer, and the terminal

A request may also be on a project in a folder the person allowed on their own computer, and be made and followed from
the terminal: [doug-0219](doug-0219-local-folder-and-cli.md).

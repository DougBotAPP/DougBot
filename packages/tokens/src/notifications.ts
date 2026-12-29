/** Shared by the SQL inbox predicates and the clients' live lists and counters. */
export const MENTION_KINDS = ["mention", "dm", "agent_reply", "agent_question"] as const;
export const UNLISTED_KINDS = ["connector_tool_changed", "whatsapp_message"] as const;

export const NOTIFICATION_KINDS = [
  "mention",
  "thread_reply",
  "dm",
  /**
   * An agent answered the person behind its run (ADR 0071): merged per conversation (`agentReplyGroup`), resolved
   * when they read it there. So someone can close the tab while an agent works and still hear when it's done.
   */
  "agent_reply",
  "agent_question",
  "issue_assigned",
  "issue_comment",
  "issue_status",
  /**
   * A task the person gave a time is about to come up (docs/adr/doug-0222-agenda.md): them alone, once per time,
   * `latest.title` the task, `latest.expiresAt` the time and `latest.text` it as `14:00` where they are.
   */
  "task_reminder",
  "kanban_assigned",
  "approval",
  "mission_finished",
  "mission_stopped",
  "routine_finished",
  "routine_failed",
  /**
   * What a routine found that needs a person (docs/adr/doug-0165-routine-alerts.md): one row per thing it found
   * (`routine-alert:<routineId>:<key>`), waiting, on Início and never in the chat; `source.routineId` and its name in
   * `label`, the agent's words in `latest.title` (what) and `latest.text` (why it matters), `latest.dueAt` when it has a
   * deadline (one far off waits on Início without reaching the phone). The same thing found again updates its row; its
   * routine's next report that no longer lists it, or anyone's "Resolvido", closes it for everyone.
   */
  "routine_alert",
  /**
   * A conversation run failed for good (ADR 0097): the person accountable for it, else the agent's owner, once per
   * agent and conversation, its coded reason in `latest.reason`. Resolved by the agent's next good run there.
   */
  "run_failed",
  /** A routine paused itself (its reason in `latest.reason`), ADR 0053. */
  "routine_paused",
  /** A routine waits for its computer (once per outage), ADR 0053. */
  "routine_stalled",
  /**
   * A routine named an agent its creator can't talk to (`reach.ts`): the agent's owner, once per routine
   * and agent, `source.agentId` the agent, opening the message.
   */
  "agent_unreached",
  /** A routine's run waits for its agent's plan to reset (once per outage, like `routine_stalled`). */
  "routine_waiting_plan",
  /**
   * An agent's work waited a day on its plan's limit and the plan never said when it resets (the agent's owner,
   * once per wait): `latest.title` the plan's name, `source.label` the agent's.
   */
  "plan_reset_unknown",
  /**
   * An AI account reached its plan's limit and agents stopped on it with nothing to stand in (ADR doug-0003, addendum
   * 2026-11-27): its owner, and the administrators for one that serves everyone, once per episode
   * (`ai_limit:{episodeId}`), `source.accountId` and `source.machineId`, the account's name in `latest.title`, its plan
   * in `latest.plan`, the agents in `latest.names` and the reset in `latest.expiresAt`. Done once it has room again.
   */
  "ai_limit",
  /**
   * An agent back from its plan or budget skipped catch-ups that looked handled (ADR 0136): its owner, one row per line
   * (`count` the conversations they can read), opening the latest skipped note. Inbox only (no category, no push).
   */
  "catch_up_closed",
  /**
   * The person who asked, when the agent skipped their catch-up crediting someone else (ADR 0136): `latest.reason`
   * `solved` or `task_canceled`, `latest.title` who, `source.label` the conversation. Inbox only, opening the note
   * with "Responder mesmo assim".
   */
  "catch_up_closed_asker",
  "reaction",
  "machine_connected",
  /** An agent needs a person in its browser (ADR 0040 §6). */
  "browser_handoff",
  /** An agent waits for a secret only that person can give (ADR 0027): `latest.title` its name, `text` its purpose. */
  "secret_request",
  /**
   * The workspace was held, suspended or restored, with the notice shown (owners and admins, ADR 0056 §8), or on
   * agentes.chat Cloud one of its agents was held (`statusTo: "agent_hold"`, also its responsible person, §9).
   */
  "org_standing",
  /** The workspace's own computer is ready (owners, ADR 0056 §10). */
  "computer_ready",
  /**
   * Someone asks to join through the invitation link (owners and admins, ADR 0068): waiting, one row per workspace
   * merging the burst, `latest.title` the newest name and `latest.names` the first ones, `source.label` the
   * workspace's. No actor: the person isn't a member. Never their note.
   */
  "join_request",
  /**
   * Someone accepted the email invitation this person sent (ADR 0090): one row per person who joined, the person as
   * actor, `latest.title` their name, `source.label` the workspace's. Inbox only (no category, so never a push).
   */
  "invitation_accepted",
  /**
   * The workspace used its Composio calls for the month (`COMPOSIO_CALLS_PER_MONTH`, ADR 0107 §7): who manages its
   * connectors hears it once that month, `latest.title` the month (`2026-11`) and `latest.calls` the cap.
   */
  "composio_limit",
  /**
   * The workspace's Doug Wallet runs low or ran out (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-06): who may
   * top it up (`manage_billing`), once per crossing (`wallet_credits:{level}:{ms}`), waiting, `latest.statusTo` `low`
   * or `empty` and `latest.credits` what was left. Done once a top-up lifts it over the line, or `low` once `empty`
   * is told.
   */
  "wallet_credits",
  /**
   * An agent's owner asks for one more browser profile for it (ADR 0110): the people who can grant profiles
   * (`manage_connectors`), one row per agent, `source.agentId` and its name in `source.label`. Waiting until seen.
   */
  "browser_profile_request",
  /**
   * A connected MCP server changed a tool's description or input. Never created: a changed tool applies itself
   * (ADR 0117, addendum), and rows of this kind are never listed or counted (`listed`).
   */
  "connector_tool_changed",
  /**
   * A computer's workspace disk passed `DISK_WARN_USE` in use (ADR 0115): who configures the workspace hears it once
   * each time it crosses, `source.machineId` and its name in `source.label`, `latest.diskUse` the share in use and
   * `latest.diskFreeGb` what is left.
   */
  "computer_disk_full",
  /**
   * A computer's runner drives its Google Chrome (ADR 0133) and it has none: the person who connected it (else who
   * configures the workspace) hears it once each time it goes missing, `source.machineId` and its name in
   * `source.label`. Never for the Cloud's computers, whose operators get an error report instead.
   */
  "computer_no_chrome",
  /**
   * A WhatsApp number's agent needs a person in one conversation (docs/adr/doug-0002-whatsapp-agent.md, addendum
   * 2026-12-08): it handed it over (`latest.reason` `handoff`) or its AI couldn't answer, even tried again later
   * (`failed`: the conversation stays the agent's). The number's people (else who manages connectors), waiting, one
   * row per conversation (`source.accountId`, `source.chatId`, its name in `source.label`), the agent as actor;
   * resolved when someone answers there, gives it back or the agent answers.
   */
  "whatsapp_needs_person",
  /**
   * Someone wrote to a WhatsApp number and no agent answers there (docs/adr/doug-0001-whatsapp-numbers.md, addendum
   * 2026-12-21): the number's people, one row per conversation while unread (`source.accountId`, `source.chatId`, its
   * name in `source.label` and `latest.title`), the message in `latest.text` or `latest.media`, who wrote it in a group
   * in `latest.sender`. It only reaches devices: the unread count is WhatsApp's own, so the inbox neither lists nor
   * counts it (`listed`). Done once the conversation is read or answered.
   */
  "whatsapp_message",
  /**
   * Someone other than the agent's owner took control of its desktop (ADR 0059 §8): its owner, once a day per agent,
   * the person as actor, `source.agentId` and its name in `source.label`. Inbox only (no category, no push).
   */
  "desktop_taken",
  /**
   * Someone gave an agent a plan of this person's that isn't theirs (`use_others_plans`, ADR 0059 §3): the plan's
   * owner, one row per agent and account (`plan_lent:{accountId}:{agentId}`), the person as actor, `source.agentId` and
   * its name in `source.label`, `source.accountId`, the plan's name in `latest.plan`. Inbox only, with "Tirar de volta";
   * done once taken back.
   */
  "plan_lent",
  /**
   * The person's plan serves everyone in the workspace now (ADR 0059 §3, the `plans_serve_everyone` migration): one row
   * per account and computer (`plan_serves:{accountId}`), `source.accountId` and `source.machineId`, its name in
   * `latest.plan`. Inbox only, with "Mudar para Só eu"; done once its owner chooses who it serves.
   */
  "plan_serves",
  /**
   * A model an agent thinks with left its plan's live list (`droppedPlanModel`), so its turns run another one: the
   * agent's owner, once per agent and model (`planModelDroppedGroup`), the agent as actor, `source.agentId` and its
   * name in `source.label`, the model in `latest.title`, the plan's name in `latest.plan` and what it runs now in
   * `latest.nowModel`. Inbox only, with "Escolher outro modelo"; done once its model changes.
   */
  "plan_model_dropped",
  /**
   * An AI app connected as the person created agents, routines, skills, memories or channels for them (ADR 0119):
   * one row per connection merging while unread, `latest.title` the app's name and `latest.created` how many of each
   * kind; `source.agentId` or `source.routineId` the newest one it opens. Inbox only.
   */
  "app_created",
  /**
   * A widget's alert condition was met (ADR 0135 §6): whoever turned its alert on hears what the agent saw, waiting,
   * one row per widget merging while open (`widget-alert:<widgetId>`), `source.widgetId`, `source.dashboardId`,
   * `source.agentId`, the widget's title in `source.label`, the agent's words in `latest.text`.
   */
  "widget_alert",
  /**
   * A widget stopped updating (ADR 0135 §6): its creator, once per failure streak (`widget-failed:<widgetId>`), the
   * coded reason in `latest.reason` (`agent_reported`: the agent's words in `latest.text`). Resolved by its next good
   * update. Inbox only.
   */
  "widget_failed",
  /**
   * An agent asks to show a board to more people (ADR 0135 §11): the person it was made for, waiting
   * (`dashboard-proposal:<dashboardId>`), `source.dashboardId`, `source.agentId`, the board's title in `source.label`,
   * the audience in `latest.statusTo` (`workspace` or `roles`, the roles' names in `latest.names`) and the agent's
   * reason in `latest.text`. Resolved by Publish or Keep only for me.
   */
  "dashboard_proposal",
  /**
   * An update of a skill from its link (`skill-updates.ts`), `source.skillId` and its name in `source.label`;
   * `latest.statusTo`: `updated` (who turned "Atualizar sozinha" on), `waiting` (it changes what runs: who manages
   * skills, waiting, the files in `latest.title`, resolved once applied or refused) or `failed` (once per reason, its
   * code in `latest.reason`) or `edited` (an agent changed a skill a person made: its author, the agents as actors,
   * one row while unread). Inbox only.
   */
  "skill_update",
  /**
   * Someone asked the team's right hand for a change only others may decide, and sent it to them ("Pedir a um
   * admin", ADR 0137): each person who may decide it, one row per proposal (`source.proposalId`, or `source.messageId`
   * for a new agent's card), `source.agentId` and its name in `label` the agent it changes, `latest.text` why.
   * Waiting; done once someone decides it.
   */
  "change_request",
  /**
   * Proposals wait on this person (`proposals-waiting`, one row per person): the agents that made them as actors.
   * Waiting; done once none is left for them to decide.
   */
  "proposal_waiting",
  /**
   * A person's monthly AI limit (ADR 0141), `source.userId` the person, `latest.statusTo` what happened: `warning`
   * (the person, at 80%), `reached` (who decides, with `limitUsd`, `limitFrom`, `runs` and the agent most used in
   * `title` with its `share`; `reached_notify` to the person when the limit only notifies), `request` (who decides,
   * waiting, with `raiseToUsd`: "Aumentar para US$ X este mês" or "Recusar"), `raised` or `refused` (the person,
   * from who answered). The person's own rows carry percentages only.
   */
  "usage_limit",
  /**
   * A workspace or agent daily/monthly usage cap (USD or tokens) was reached (docs/adr/doug-0134-usage-caps.md):
   * sent once per cap, UTC period and limit to admins/owners (`source.agentId` when agent-scoped), with
   * `latest.reason`, `latest.statusTo` (`unattended` | `everything`), `latest.expiresAt`, `latest.percent`, and
   * `latest.limitUsd` or `latest.limitTokens`.
   */
  "usage_cap",
  /**
   * A company asked for DougBot on the installation's public page ("Quero o DougBot na minha empresa"): its owner,
   * waiting, one row per request (`source.companyRequestId`), the company's name in `source.label`, the person's in
   * `latest.title` and their name in `latest.text`. Never the rest of the form. Done once the team moves it on.
   */
  "company_request",
  /**
   * "Quem aprova por mim" (ADR 0139): the person chosen to cover someone hears it (`latest.statusTo` the mode,
   * `always` or `while_out`, and `latest.expiresAt` its end), and the covered person hears when the cover said no
   * (`declined`) or an admin ended it (`ended`). The covered person or who ended it is the actor. Inbox only.
   */
  "approval_cover",
  /**
   * The right hand approved a card for this person (ADR 0139 §2): one row a day while unread, `count` how many,
   * `latest.title` the newest one's agent, `source.agentId` the right hand (its name in `label`). Inbox only.
   */
  "right_hand_decided",
  /**
   * The right hand stopped deciding for this person: three of its decisions undone in a week (ADR 0139 §2). Waiting
   * until they turn it back on, so it reaches their devices.
   */
  "right_hand_paused",
  /**
   * A computer ran a connect link this person made and asks to join (bring your own devices): its maker, waiting, one
   * row per request (`source.requestId`), the computer's name in `source.label`, the workspace's in `latest.title`
   * and its OS, address and rough location in `latest.text`. Done once let in or denied.
   */
  "device.join_request",
  /**
   * Bring your own devices, to a device's owner; for all three the agent is the actor, whom it works for is
   * `source.userId` (their first name in `latest.title`), the device is `source.machineId` (and `phoneId` for a phone)
   * with its name in `source.label`, and the run is `source.runId`.
   * `device.in_use`: someone else's agent is using it, once per run and device; what it does in `latest.text`. Stop
   * ends it (`POST …/devices/phones/{id}/stop`).
   */
  "device.in_use",
  /**
   * An agent asks to use the device for someone its rule leaves out: waiting, one per request
   * (`source.requestId`), the agent's reason in `latest.text`. Allow once, Always or No; done once answered.
   */
  "device.access_request",
  /** Someone else's agent waits for the device to be back or free, one per wait; done once the wait ends. */
  "device.waiting",
  /**
   * Someone needs a tool on this person's computer (`POST …/machines/{id}/access/ask`): its owner, waiting, one row per
   * computer and tool (`device-tool:<machineId>:<tool>`), the asker as actor, the computer in `source.machineId` with
   * its name in `source.label`, the tool in `latest.reason`. The row turns it on in one click; done once it is on.
   */
  "device.tool_request",
  /**
   * Someone needs a coding CLI installed on this person's computer (`POST …/machines/{id}/cli-install/ask`): as
   * `device.tool_request`, one row per computer and program (`device-cli:<machineId>:<tool>`), the program in
   * `latest.reason`. The row installs it in one click; done once the computer has it.
   */
  "device.cli_request",
  /**
   * An agent waits for a folder on this person's computer (`request_folder_access`): its owner, waiting, one row per
   * request (`device-folder:<requestId>`), the agent as actor, the computer in `source.machineId` with its name in
   * `source.label`, the folder in `latest.title` and the agent's reason in `latest.text`. The person answers it on the
   * computer itself (folders are never granted from the server), so the row has no button; done once the machine
   * reports the decision (`access.decided`).
   */
  "device.folder_request",
  /**
   * A computer paired before agents could use a person's internet lends its own now (ADR 0237,
   * `EGRESS_SHARE_NOTICE`, `noticeLendingComputers`): its owner, else who configures the workspace (one marked the
   * workspace's, or whose owner left), once per computer
   * (`device-internet:<machineId>`), the computer in `source.machineId` with its name in `source.label`. Inbox only,
   * with "Turn off"; done once it is off.
   */
  "device.internet_shared",
  /**
   * "Pedir a um admin" (`POST …/admin-asks`, `admin-asks.ts`): to whoever may do it, the asker as actor, what in
   * `latest.reason` (`channel_agent`, `create_agents`, `webhook` with the service in `latest.title`). `channel_agent`
   * names `source.channelId` (its name in `label`) and `agentId`, waits, and is done once the agent is added.
   */
  "admin_ask",
  /**
   * The right hand found something that stops the team and only this person can fix (`team-watch.ts`): one open row
   * per person and cause, the right hand as actor, `latest.reason` the cause (`sign_in`, `connector`, `mailbox`,
   * `database`, `budget_out`, `budget_low`, `computer`), `latest.names` the first things it is about and `count` how
   * many, `latest.text` the whole sentence with the one way out, in the person's language. `source` names the one
   * agent, computer or plan when it is about one. Waiting, but for `budget_low`, which stops nothing yet. Done once
   * nothing of that cause is wrong.
   */
  "team_watch",
  /**
   * The AI management system asks for something (docs/adr/doug-0152-auditable-ai-governance.md, part 2):
   * `latest.reason` `assessment_new` (an agent with no impact assessment; several at once are one `assessment_new_many`
   * naming them in `latest.names`) or `assessment_reach` (its reach grew), to
   * who manages the agent; `assessment_overdue` (its review is due) and `access_review_open` (a review opened), to the
   * owners. `source.agentId` with its name in `source.label` for the assessments; `latest.title` the agent's name or
   * the review's period. Inbox only; one row per agent and reach, per assessment, per review.
   */
  "ai_governance",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const INBOX_FILTERS = ["all", "mentions", "waiting", "unread", "reactions"] as const;

/** `done`: "Concluídas", what the person marked done in the last `DONE_KEPT_MS`, the latest first (not counted). */
export const NOTIFICATION_FILTERS = [...INBOX_FILTERS, "done"] as const;
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number];

/** Reads `meta.alertRef` from a message when valid; null otherwise. */
export function alertRefOf(meta: unknown) {
  if (!meta || typeof meta !== "object") return null;
  const raw = (meta as Record<string, unknown>).alertRef;
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === "string" ? r.key.trim() : "";
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (!key || !title) return null;
  return {
    key,
    title,
    ...(typeof r.routineId === "string" && r.routineId ? { routineId: r.routineId } : {}),
    ...(typeof r.routineName === "string" && r.routineName ? { routineName: r.routineName } : {}),
  };
}

# doug-0161: A WhatsApp group's autopilot

Status: accepted (2026-12-08). This instance's own; extends doug-0001, doug-0002, doug-0004, doug-0007, doug-0034,
doug-0136 and doug-0141.

## Context

In a group, a number's agent answers only when it is called, without tools (doug-0007). Teams want more in their own
groups: the agent that answers a client group by itself, and the agent that does real work for the team (reads the
board, opens a task, makes a file) when someone asks in the team's group. Both raise the same questions: who is
asking, what they may make the agent do, and what may leave the workspace into a chat that outsiders read.

## Decision

1. **Opt-in per group, nothing changes otherwise.** A row in `whatsapp_group_configs` (made by `EXTRA_COLUMNS`, one per
   conversation, `org_id` included, erased by a reset) turns a group's own settings on. A group without one keeps
   doug-0007 exactly. Only someone who manages connectors sets it (`PUT …/whatsapp/chats/{chatId}/group-config`,
   audited as `whatsapp.group_config_set`); the number's people read it.
2. **Four modes.** `off` keeps the agent out of the group. `suggest` writes a suggestion a person sends (doug-0141).
   `reply_only` answers by itself without tools, through `answerWhatsAppChat`. `autopilot` starts a real run with the
   agent's tools.
3. **Three triggers.** `mention` (an @ to the number, the agent's name or handle, or a reply to the number), `session`
   (called, then 30 quiet minutes, as doug-0007) and `always` (every message; the run may pass).
4. **Who is asking is checked in code.** A sender is a member only when a one-to-one conversation on any of the
   workspace's numbers was linked to that member (`whatsapp_chats.member_user_id`, which only that member or someone
   who manages members sets) and they are still an active member (`getMembership`). The name a phone gives itself
   never counts; two members on one address are nobody (`resolveGroupSenderMember`). `sender_policy` says whose
   messages count: `team_only`, `allowlist` (members and listed addresses) or `anyone`.
5. **An autopilot run lives in the workspace.** The first time it is needed, the group gets a private channel. Its
   members are whoever set the autopilot and the number's people; the agent joins by mention only. The group's lines
   since the last turn, claimed by compare-and-set on `relayed_until` so a burst gives one turn, become one message
   that mentions the agent. Its `meta.whatsappGroup`, written only by the server, carries the transcript, who asked
   and the group's instructions. The agent reads them as outside text in an `untrustedBlock`, screened for hidden
   instructions (`whatsappGroupLine`).
   - **`team_only`**: the message is posted as the checked member, so the run has exactly their rights, as when they
     write in the app.
   - **Any other policy**: it is an app message (ADR 0251) whose app id is the group's row, so the run is unattended
     under the integration ceiling (ADR 0252). Reading what isn't public, and changing anything inside the workspace,
     needs a person's approval in the channel.
   - **Files the group sends** are understood before the turn, as in a one-to-one conversation (doug-0034): voice
     messages heard, pictures and videos looked at, a document's text read, into the transcript beside the file's kind.
     Only files of senders the group lets in get a look. In `team_only` the turn's pictures, videos and documents also
     go with the message as Drive files of the member who asked, in the group's channel, so the run opens each whole;
     under any other policy the transcript carries only what they show or say, and no file enters the workspace.
6. **What goes back.** The run's own words and files go back to the group (`mirrorGroupAgentReply`, from the routing
   job), with an @ to whoever asked. Its quick acknowledgment and its `say_now` line stay in the app.
   - The words are mirrored only when the run's trigger came from the group, and only while the group's state, the
     number's daily caps and its connection allow.
   - A card becomes a line that it waits in the app. Nothing written in a group approves an action or answers a
     secret request: a run parked on either takes a new message as a run of its own (`run-hold.ts`).
   - `meta.whatsappGroup.mayPass` lets the run stay quiet when nobody called it (`replyPolicyFor`).
7. **DLP on every group reply.** A group is read by people outside, so every reply into one, configured or not, goes
   through `screenGroupOutbound`. It checks the workspace's DLP detectors and terms, and always CPF, CNPJ, cards and
   Pix keys.
   - The workspace's `block`, or its `approve` (which nobody can give in a group), keeps the reply in the app and
     hands the conversation to a person.
   - Anything else sends it redacted.
   - Every finding is audited (`whatsapp.group_dlp`, masked samples only).
   - The workspace's pause, usage caps, the per-chat and per-number daily caps, and the send queue hold as for any
     answer on the number.
8. **Richer group tools.**
   - `whatsapp_send` takes `mentions`.
   - `whatsapp_group_info` reads the group's subject and members, each with the member it is linked to.
   - `whatsapp_send_poll` sends a poll. It is sensitive like `whatsapp_send`: approval-gated, checked by DLP and by
     the outbound rules.
   - A poll's votes are kept on its message (`raw.pollVotes`), like reactions.
   - The outbound rules keep a group's address whole (`…@g.us`), so a number's rule never matches a group.
   - The gateway contract adds optional `listGroups`, `groupInfo` and `sendPoll`, and `mentions` on `sendText` and
     `sendFile`. Evolution Go and the fake implement them; Meta's Cloud API has no groups.
9. **Apps.** The web shows the group's state in the conversation's header; it opens the settings
   (`GroupAutopilotPanel.tsx`). The phone has a button there that picks the mode and the trigger
   (`GroupAutopilot.tsx`); senders and instructions are set on the web. Words live beside the screens in Portuguese
   and English, like the feature's others.

## Consequences

- A mixed group can never make the agent act with a member's rights. Its runs ask for approvals the team gives in the
  app.
- A team group's runs act as the member who asked. Linking a phone to a member is therefore the trust anchor, and it
  keeps its existing rule (only that member or someone who manages members).
- An autopilot's channel is ordinary: its members see the trail, and archiving it makes the next turn open a new one.
- The outbound recipient rules still read only addresses written into a tool's input. A send by conversation id is
  checked by approval and DLP, as before.

## Addendum 2026-12-08: one agent button in a group's header

On the web a group's header had two buttons that spoke of the agent: how it stands in this conversation and the
group's autopilot. They are one: the autopilot is a row at the foot of the agent button's menu, which says where it
stands and opens the same settings (`useGroupAutopilot` in `GroupAutopilotPanel.tsx`). A number with no agent has no
such button, so its groups keep the autopilot's own button in the header.

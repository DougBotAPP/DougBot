# doug-0172: shared Doug WhatsApp number across workspaces

Status: accepted. This instance's own (builds on doug-0001 for WhatsApp numbers, doug-0004 for the member bridge, doug-0043 for the Doug on WhatsApp, and doug-0161 for group autopilot).

## Context

Each WhatsApp number in `whatsapp_accounts` belongs to a single workspace (`org_id`). A person or company running several workspaces on the same server had to connect a separate WhatsApp number in every workspace just to talk with each workspace's Doug on WhatsApp or put the Doug in a workspace's WhatsApp groups.

Connecting one number per workspace is unnecessary friction when the goal is a single Doug number shared across the workspaces a manager controls — whether that number is connected via Evolution (QR code) or Meta's official Cloud API.

## Decision

**Explicit workspace sharing (`whatsapp_account_shares`).** A manager who holds `manage_connectors` in both a number's home workspace (`account.org_id`) and another workspace (`target_org_id`) may share that number with `target_org_id`. Sharing works identically for Evolution (QR) and Meta Cloud API numbers. Either workspace's manager may revoke the share at any time, which also clears that workspace's member routes, group routes, and group configs on the number.

**Strict tenant isolation.** Sharing a number never exposes the home workspace's client chats or unshared groups to adopted workspaces:
- In a shared workspace, the number appears as a read-only shared Doug number (`shared: true`, `sharedFromOrgName`).
- A shared workspace cannot read the home workspace's client conversations or send arbitrary outbound messages to strangers through the shared number.
- Its members can link their own phone (`DOUG-XXXXXX`), talk 1:1 with that workspace's Doug, and configure groups explicitly bound to that workspace.

**1:1 DM routing (`whatsapp_shared_member_routes`).**
- A member of any workspace sharing the number links their phone with a one-use `DOUG-XXXXXX` code generated in that workspace (`whatsapp/link-me.ts`). Claiming the code links the 1:1 chat to `member_user_id` and sets that workspace as their active workspace on the number.
- When a linked member belongs to multiple workspaces sharing the number, they switch their active workspace directly from WhatsApp with `/ws` or `/workspace` (lists their workspaces on that number) and `/ws <number or name>` / `/workspace <number or name>` (switches active workspace and confirms in Portuguese or English).
- Messages in the 1:1 chat relay into the member's DM with the active workspace's Doug (`relayToMember` with `targetOrgId`), and replies mirror back to WhatsApp (`mirrorAgentReply`), keeping permissions, memory, approvals, usage, and audit strictly inside the active workspace.

**Group routing (`whatsapp_shared_group_routes`).**
- By default, a group on a shared number belongs to the home workspace (`account.org_id`).
- A group may be explicitly bound to a single shared workspace `target_org_id` in two ways:
  1. From WhatsApp inside the group: a verified member who holds `manage_connectors` in `target_org_id` sends `/ws <name>` or `/workspace <name>` (or `/ws` to check the current binding). Binding creates or updates the group's `whatsapp_group_configs` row in `target_org_id` with autopilot enabled for `target_org_id`'s Doug (mention trigger, `team_only` sender policy by default).
  2. From the app UI (`PUT …/whatsapp/accounts/{accountId}/chats/{chatId}/workspace`), by a manager holding `manage_connectors` in both workspaces.
- Inbound group messages, sender verification (`resolveGroupSenderMember` scoped to `account.id` + `getMembership(db, userId, targetOrgId)`), autopilot runs (`runGroupAutopilot`), DLP screening, and reply mirroring (`mirrorGroupAgentReply`) all execute under `target_org_id`.

## Consequences

- One connected WhatsApp number (QR or Meta Cloud API) can serve the Doug across any number of workspaces managed by the same team, for both 1:1 DMs and WhatsApp groups.
- Every tenant-owned table (`whatsapp_account_shares`, `whatsapp_shared_member_routes`, `whatsapp_shared_group_routes`) carries `org_id` and is erased on workspace reset (`RESET_ERASES`).
- Revoking a share or removing a member from a workspace immediately stops routing to that workspace.

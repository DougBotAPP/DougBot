# ADR doug-0120: Report a message, block a person

- Status: accepted
- Date: 2026-12-03

## Context

The phone app goes to the App Store and Google Play. A place where people and AI agents write needs a way to report
what is wrong with a message (Apple's guideline 1.2 for user-generated content, Google Play's policy for AI-generated
content), and a way to stop hearing from a person.

## Decision

- Reporting: `POST …/channels/{channelId}/messages/{messageId}/report` (`apps/server/src/routes/app/safety.ts`) takes a
  reason from `REPORT_REASONS` and an optional note of at most `REPORT_NOTE_MAX` characters. Whoever reads the
  conversation may report a message that is not their own, a person's or an agent's. One report per person and
  message (`content_reports`, a unique index; reporting again says `reported: false`). Each person may send
  `REPORTS_PER_HOUR` reports an hour. The workspace's administrators read it in the audit log (`message.reported`),
  and whoever runs the server gets an email through the support mail (`SUPPORT_EMAIL`, `queueSupportEmail`) when the
  server has that address. No new notification kind: the audit log and the email are the existing ways to reach them.
- Blocking: `PUT`/`DELETE …/blocks/{userId}` and `GET …/blocks` (`user_blocks`, per workspace). A block closes the DM
  between the two people, both ways (`assertNoBlockInDm` in `postPersonMessage`, `openDm` for a new one; an old DM stays
  readable), and nothing the blocked person does reaches the blocker as a notification (`notify` drops the blockers of
  its actor). A DM with an agent, a channel and a group DM are not closed. In a channel the blocker's app folds the
  blocked person's messages with "Show" (client only): the server still delivers them, since the channel is shared.
- Both tables are made by `EXTRA_COLUMNS`. A workspace reset erases the reports (their messages go) and keeps the blocks
  (they are about people, who stay).

## Consequences

A blocked person is told only that they can't message this person (`block.dm`). Blocking is per workspace. Reports are
read in the audit log and the operator's inbox, not in a screen of their own.

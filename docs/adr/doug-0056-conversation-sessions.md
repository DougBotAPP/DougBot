# doug-0056: A conversation's sessions ("Nova sessão")

Status: accepted. This instance's own. 2026-11-21. Asked by the owner with the redesign (docs/adr/doug-0055-redesign-vidro.md,
the pencil at the conversation's top right). Builds on ADR 0015 and doug-0038 (parallel work: runs keep their own
sessions) and on how a computer brain resumes a session (`brains/select.ts`).

## Context

A conversation with an agent is one long thread. People want what a chat app's "new chat" gives: an empty screen and an
agent that starts fresh on a new subject, without the old conversation in its context (and its cost), while the agent
keeps what it learned (memory, skills) and the earlier conversation stays one tap away.

## Decision

1. **A session is a boundary in the conversation**, a row of `conversation_sessions` (org, channel, who started it,
   when, made by `EXTRA_COLUMNS`). A session runs from its start to the next one's. The conversation before the first
   boundary is the first session (`first` in the routes).
2. **The agent's context respects it.** `buildRunContext` (`context.ts`) reads the conversation's top-level history only
   inside the window of the session that was current when the run was made (`sessionWindowAt`, `inSessionSql`). Its
   memory, skills, the workspace's context and everything else `context.ts` adds stay: none of them is the
   conversation. A thread keeps its own history.
3. **A computer brain starts a new session too.** `sessionFor` never resumes a brain session from a run made before the
   current boundary, so Claude Code or Codex start without the earlier turns.
4. **Nothing at work is lost.** A run's window is its own creation's, so a run that was at work when the boundary came
   (or waits and comes back later) still reads what it read. The runs at work at the boundary are kept on the new
   session (`held_run_ids`): their replies belong to the session before (the new one's context and screen leave them
   out), and a run always reads its own messages.
5. **Earlier sessions are kept and listed**: `GET …/channels/{channelId}/sessions` (the current one first, each with
   its title, the first thing a person said in it, its dates and its count), `GET …/sessions/{id}/messages` (one
   session, read only) and `POST …/sessions/{id}/reopen`: a new boundary now that carries the reopened session's
   stretches (`spans`), so the agent reads it again and the screen shows it; the session it replaced stays listed.
   `POST …/sessions` starts one. Only who reads the conversation does any of it (`requireChannelAccess`).
6. **The screen** shows the current session only (its stretch and what it carries, `inCurrentSession` in
   `packages/client/src/conversation/types.ts`); older pages stop at the session's earliest stretch. In a channel the
   pencil starts a session there the same way, for everyone in it. The web's "···" › "Sessões anteriores" lists them
   and reopens one; the phone app uses the same hooks (`useSessions`, `useStartSession`, `useReopenSession`,
   `useSessionMessages`).

## Consequences

- One more read per run (the session row, indexed by org, channel and time) and one condition on the history query.
- A conversation with no boundary behaves exactly as before.
- Search, the Drive and notifications are not split by session: they find a message wherever it is, and opening it
  from there shows it in its conversation as before.

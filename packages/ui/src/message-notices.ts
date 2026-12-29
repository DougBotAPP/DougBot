/** Conversation events shared by the engine (including SQL) and the two clients.
 * An agent-only event has no row. A quiet event can have a row but never counts as news.
 */
const visibility = {
  routine_handoff: "news",
  consult_reply: "news",
  agent_note: "agent",
  wait_result: "agent",
  talker_reply: "news",
  proposal_result: "agent",
  poll_result: "agent",
  follow_up: "quiet",
  wake_skipped: "quiet",
  work_check_in: "agent",
  run_stopped: "quiet",
  github_event: "news",
  work_follow_up: "agent",
  instinct_check_in: "agent",
  context_compaction_ineffective: "quiet",
  context_compaction_stopped: "quiet",
  provider_retrying: "quiet",
  run_retried: "quiet",
  agent_interrupted: "agent",
  team_incident: "agent",
  review_decision: "agent",
  portal_watch: "agent",
  meeting_request: "agent",
} as const;
export type NoticeKind = keyof typeof visibility;
export const NOTICE_KINDS: readonly NoticeKind[] = Object.keys(visibility) as NoticeKind[];
export const AGENT_ONLY_NOTICES: readonly NoticeKind[] = NOTICE_KINDS.filter((k) => visibility[k] === "agent");
export const QUIET_NOTICES: readonly NoticeKind[] = NOTICE_KINDS.filter((k) => visibility[k] === "quiet");
export const agentOnlyKinds: ReadonlySet<string> = new Set(AGENT_ONLY_NOTICES);
const quiet: ReadonlySet<string> = new Set([...AGENT_ONLY_NOTICES, ...QUIET_NOTICES]);

type Meta = Record<string, unknown> | null | undefined;
const kindOf = (meta: Meta) => (meta?.notice as { kind?: string } | undefined)?.kind ?? "";
export const isAgentOnlyNotice = (meta: Meta) => agentOnlyKinds.has(kindOf(meta));
export const isQuietNotice = (meta: Meta) => quiet.has(kindOf(meta));
export const isSilentAutoWork = (meta: Meta) => (meta?.longWork as { silent?: unknown } | undefined)?.silent === true;

/** Undefined means ordinary message. An empty string explicitly suppresses agent instructions. */
export function noticeWords(body: string, meta: Meta) {
  const notice = meta?.notice as { kind?: unknown; refs?: { answer?: unknown } } | undefined;
  if (!notice || typeof notice !== "object") return;
  if (notice.kind === "routine_handoff" || notice.kind === "talker_reply" || notice.kind === "github_event")
    return body;
  return notice.kind === "consult_reply" && typeof notice.refs?.answer === "string" ? notice.refs.answer : "";
}

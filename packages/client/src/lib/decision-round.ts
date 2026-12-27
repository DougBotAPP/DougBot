import type { AppNotification, Approval, CalendarEvent, WorkingRun } from "../api/types";
import { approvalAction, approvalTraits } from "./approval-kind";
import { myRsvp } from "./calendar";
import { approvalAsks } from "./decisions";
import { matchesFilter } from "./notifications";

export const ROUND_TIMES = [30, 90, 180] as const;
export type RoundTime = (typeof ROUND_TIMES)[number];

export type QuickDecision = {
  key: string;
  agentId: string;
  forAgentId?: string;
  notice: AppNotification;
  seconds: number;
} & (
  | { kind: "question"; questionId: string; text: string; choices: string[] }
  | { kind: "approval"; approval: Approval }
);

export function quickDecisions(
  notices: readonly AppNotification[],
  approvals: readonly Approval[],
  runs: readonly WorkingRun[],
  now: number,
): QuickDecision[] {
  const pending = new Map(approvals.filter((item) => item.status === "pending").map((item) => [item.id, item]));
  const cards = new Map<string, number>();
  for (const { messageId } of pending.values()) {
    if (messageId) cards.set(messageId, (cards.get(messageId) ?? 0) + 1);
  }
  const working = new Map(runs.map((run) => [run.runId, run]));
  const result = new Map<string, QuickDecision>();
  for (const notice of notices) {
    if (!matchesFilter(notice, "waiting", now)) continue;
    const { source, latest } = notice;
    let item: QuickDecision;
    if (notice.kind === "agent_question" && source.questionId) {
      const actor = notice.actors[0];
      const title = latest.title?.trim();
      const detail = latest.text?.trim();
      const text = title && detail && title !== detail ? `${title} ${detail}` : title || detail;
      const choices = latest.suggestions;
      if (!text || text.length >= 280 || text.endsWith("…") || actor?.type !== "agent" || !choices?.length) continue;
      if (choices.some((choice) => !choice.trim()) || new Set(choices).size !== choices.length) continue;
      const length = text.length + choices.join("").length;
      item = {
        kind: "question",
        key: `question:${source.questionId}`,
        questionId: source.questionId,
        agentId: actor.id,
        notice,
        text,
        choices,
        seconds: length <= 120 && choices.length <= 3 ? 20 : length <= 240 ? 30 : 45,
      };
    } else if (notice.kind === "approval" && source.approvalId) {
      const approval = pending.get(source.approvalId);
      if (
        !approval?.canDecide ||
        notice.count !== 1 ||
        !approval.routine ||
        !(Date.parse(approval.expiresAt) > now) ||
        approval.editableDraft ||
        approvalAsks(approval) !== "approve" ||
        approvalAction(approval) !== "other" ||
        approvalTraits(approval).length > 0 ||
        (approval.messageId && cards.get(approval.messageId) !== 1)
      )
        continue;
      item = {
        kind: "approval",
        key: `approval:${approval.id}`,
        agentId: approval.agentId,
        approval,
        notice,
        seconds: approval.detail.length + (approval.why?.length ?? 0) > 160 ? 45 : 30,
      };
    } else continue;
    const runId = item.kind === "question" ? source.runId : item.approval.runId;
    const run = runId ? working.get(runId) : undefined;
    if (
      run?.agentId === item.agentId &&
      run.status === (item.kind === "question" ? "waiting_input" : "waiting_approval") &&
      run.forAgentId &&
      run.forAgentId !== item.agentId
    )
      item.forAgentId = run.forAgentId;
    result.set(item.key, item);
  }
  return [...result.values()];
}

const compareIso = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function planRound(items: readonly QuickDecision[], budget: RoundTime) {
  const remaining = [...items].sort(
    (first, second) =>
      first.seconds - second.seconds ||
      compareIso(first.notice.createdAt, second.notice.createdAt) ||
      first.key.localeCompare(second.key),
  );
  const n = remaining.length;
  const used = new Uint8Array(n);
  const agents = new Set<string>();
  const keys: string[] = [];
  let seconds = 0;
  let limit = n;
  let firstUnused = 0;
  let hasForAgent = 0;
  for (let i = 0; i < n; i++) {
    if (remaining[i]?.forAgentId) hasForAgent++;
  }
  let coveredAll = false;

  while (firstUnused < limit) {
    while (limit > firstUnused) {
      const tail = remaining[limit - 1];
      if (!tail || seconds + tail.seconds <= budget) break;
      limit--;
    }
    if (firstUnused >= limit) break;

    let best = -1;
    if (coveredAll) {
      best = firstUnused;
    } else {
      const maxPossible = hasForAgent > 0 ? 2 : 1;
      let reach = -1;
      for (let i = firstUnused; i < limit; i++) {
        if (used[i]) continue;
        const item = remaining[i];
        if (!item) continue;
        const extra = (agents.has(item.agentId) ? 0 : 1) + (item.forAgentId && !agents.has(item.forAgentId) ? 1 : 0);
        if (extra > reach) {
          best = i;
          reach = extra;
          if (reach === maxPossible) break;
        }
      }
      if (reach === 0) coveredAll = true;
    }
    if (best < 0) break;
    const next = remaining[best];
    if (!next) break;
    used[best] = 1;
    if (next.forAgentId) hasForAgent--;
    seconds += next.seconds;
    keys.push(next.key);
    agents.add(next.agentId);
    if (next.forAgentId) agents.add(next.forAgentId);
    while (firstUnused < limit && used[firstUnused]) firstUnused++;
  }
  return { budget, keys, agents: agents.size, seconds };
}

export function meetingSoon(events: readonly CalendarEvent[], userId: string, now: number) {
  const mine = (actor: CalendarEvent["createdBy"]) => actor.type === "person" && actor.id === userId;
  let next = Number.POSITIVE_INFINITY;
  for (const event of events) {
    const start = Date.parse(event.start);
    if (event.allDay || !(start > now && start <= now + 5 * 60_000) || !(Date.parse(event.end) > start)) continue;
    const reply = myRsvp(event, userId);
    if (reply === "declined" || (!mine(event.createdBy) && reply !== "accepted")) continue;
    const others = [event.createdBy, ...event.participants].some((actor) => actor.type === "person" && !mine(actor));
    if (others) next = Math.min(next, start);
  }
  return Number.isFinite(next) && next - now >= 120_000 ? next : null;
}

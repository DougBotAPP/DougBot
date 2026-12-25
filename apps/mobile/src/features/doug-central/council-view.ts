import type { CentralCouncil, CouncilBoard, CouncilMember, CouncilSeat, StartCouncil } from "@dougbot/client";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { matches } from "../search/logic";

export const QUESTION_LIMIT = 2000;
export const MAX_MEMBERS = 3;
export const MEMBER_BATCH = 5;
export const activeCouncil = (c: CentralCouncil) => c.status === "running" || c.status === "queued";
export const seatKey = (m: CouncilSeat) => `${m.orgId}:${m.agentId}`;
export const crossesWorkspaces = (members: CouncilSeat[]) => new Set(members.map((m) => m.orgId)).size > 1;

/** The whole report can quote any participant. Drop it if even one workspace is outside this account. */
export function councilView(
  board: CouncilBoard | undefined,
  workspaces: Pick<DougCentralWorkspace, "orgId" | "name" | "standing">[],
) {
  const names = new Map(workspaces.map((w) => [w.orgId, w.name]));
  const open = new Set(workspaces.filter((w) => w.standing === "active").map((w) => w.orgId));
  const candidates = board?.candidates.filter((m) => open.has(m.orgId)) ?? [];
  const reports = board?.councils.filter((c) => c.members.length && c.members.every((m) => names.has(m.orgId))) ?? [];
  return { names, candidates, reports, active: reports.find(activeCouncil) };
}

export interface CouncilDraft {
  question: string;
  members: CouncilMember[];
  shareOpinions: boolean;
}

export const blankCouncil: CouncilDraft = { question: "", members: [], shareOpinions: false };

export function editQuestion(draft: CouncilDraft, question: string): CouncilDraft {
  return { ...draft, question, shareOpinions: false };
}

/** Order of selection sets the moderator, even when the roster was filtered or re-ordered by a refresh. */
export function toggleMember(draft: CouncilDraft, member: CouncilMember): CouncilDraft {
  const others = draft.members.filter((m) => seatKey(m) !== seatKey(member));
  if (others.length === draft.members.length) {
    if (others.length >= MAX_MEMBERS) return draft;
    others.push(member);
  }
  return { ...draft, members: others, shareOpinions: false };
}

/** A change of agent or model also needs a fresh choice, even with no tap on this device. */
export function currentDraft(draft: CouncilDraft, candidates: CouncilMember[]): CouncilDraft {
  const members = draft.members.filter((m) =>
    candidates.some((c) => seatKey(c) === seatKey(m) && m.model === c.model && m.name === c.name),
  );
  return members.length === draft.members.length ? draft : { ...draft, members, shareOpinions: false };
}

export function councilOptions(
  candidates: CouncilMember[],
  picked: CouncilMember[],
  names: Map<string, string>,
  search: string,
) {
  return candidates.filter(
    (m) => !picked.some((p) => seatKey(p) === seatKey(m)) && matches(search, m.name, m.model, names.get(m.orgId)),
  );
}

export function councilInput(draft: CouncilDraft, blocked: boolean): StartCouncil | null {
  const question = draft.question.trim();
  const members = draft.members.map(({ orgId, agentId, model }) => ({ orgId, agentId, model }));
  const across = crossesWorkspaces(members);
  if (
    blocked ||
    !question ||
    question.length > QUESTION_LIMIT ||
    members.length < 2 ||
    members.length > MAX_MEMBERS ||
    new Set(members.map(seatKey)).size !== members.length ||
    (across && !draft.shareOpinions)
  )
    return null;
  return { question, members, shareOpinions: across };
}

import type { CentralCouncil, CouncilBoard, CouncilMember, CouncilSeat, StartCouncil } from "@dougbot/client";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { matches } from "../search/logic";

export const QUESTION_LIMIT = 2000;
export const MAX_MEMBERS = 3;
export const MEMBER_BATCH = 5;
export const activeCouncil = (c: CentralCouncil) => c.status === "running" || c.status === "queued";
export const seatKey = (m: CouncilSeat) => `${m.orgId}:${m.agentId}`;

export function crossesWorkspaces(members: CouncilSeat[]): boolean {
  const first = members[0]?.orgId;
  if (first === undefined) return false;
  for (let i = 1; i < members.length; i++) {
    if (members[i]?.orgId !== first) return true;
  }
  return false;
}

/** The whole report can quote any participant. Drop it if even one workspace is outside this account. */
export function councilView(
  board: CouncilBoard | undefined,
  workspaces: Pick<DougCentralWorkspace, "orgId" | "name" | "standing">[],
) {
  const names = new Map<string, string>();
  const open = new Set<string>();
  for (const w of workspaces) {
    names.set(w.orgId, w.name);
    if (w.standing === "active") open.add(w.orgId);
  }
  const candidates: CouncilMember[] = [];
  const reports: CentralCouncil[] = [];
  let active: CentralCouncil | undefined;
  if (board) {
    for (const m of board.candidates) {
      if (open.has(m.orgId)) candidates.push(m);
    }
    for (const c of board.councils) {
      if (!c.members.length) continue;
      let allKnown = true;
      for (const m of c.members) {
        if (!names.has(m.orgId)) {
          allKnown = false;
          break;
        }
      }
      if (!allKnown) continue;
      reports.push(c);
      if (active === undefined && activeCouncil(c)) active = c;
    }
  }
  return { names, candidates, reports, active };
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
  if (draft.members.length === 0) return draft;
  const bySeat = new Map<string, CouncilMember>();
  let duplicates: Map<string, CouncilMember[]> | null = null;
  for (const c of candidates) {
    const k = seatKey(c);
    const prev = bySeat.get(k);
    if (prev === undefined) {
      bySeat.set(k, c);
    } else {
      if (!duplicates) duplicates = new Map();
      let list = duplicates.get(k);
      if (!list) {
        list = [prev];
        duplicates.set(k, list);
      }
      list.push(c);
    }
  }
  const members = draft.members.filter((m) => {
    const k = seatKey(m);
    const list = duplicates?.get(k);
    if (list) return list.some((c) => m.model === c.model && m.name === c.name);
    const c = bySeat.get(k);
    return c !== undefined && m.model === c.model && m.name === c.name;
  });
  return members.length === draft.members.length ? draft : { ...draft, members, shareOpinions: false };
}

export function councilOptions(
  candidates: CouncilMember[],
  picked: CouncilMember[],
  names: Map<string, string>,
  search: string,
) {
  const pickedKeys = new Set<string>();
  for (const p of picked) pickedKeys.add(seatKey(p));
  return candidates.filter((m) => !pickedKeys.has(seatKey(m)) && matches(search, m.name, m.model, names.get(m.orgId)));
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

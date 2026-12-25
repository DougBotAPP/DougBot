import type { MissionTeammate, RoutineBrainInput } from "@dougbot/client";
import { useCallback, useSyncExternalStore } from "react";
import { dropPreviews, type Picked } from "@/hooks/usePickedFiles";

/**
 * The request being written on DEV's first screen (docs/adr/doug-0217-dev-area.md): it stays while another request is
 * looked at, and its words stay through a sign-in elsewhere (GitHub, Vercel, Cloudflare), which leaves the page. The
 * files live only as long as the page does.
 */
export interface DevDraft {
  goal: string;
  /** `projectOf`'s id, a repository's, or "another project"; left out, the last one worked on. */
  projectId?: string;
  /** The lead; left out, who worked on the project last. */
  agentId?: string;
  /** Who programs, when picked, and the lead whose AIs it was picked among. */
  ai?: { agentId: string; input: RoutineBrainInput };
  team: MissionTeammate[];
  files: Picked[];
}

const EMPTY: DevDraft = { goal: "", team: [], files: [] };
const drafts = new Map<string, DevDraft>();
const readers = new Set<() => void>();
const keyOf = (orgId: string) => `dougbot.dev-draft.${orgId}`;

function kept(orgId: string): DevDraft {
  try {
    const said = JSON.parse(sessionStorage.getItem(keyOf(orgId)) ?? "null") as Partial<DevDraft> | null;
    if (!said || typeof said.goal !== "string") return EMPTY;
    return {
      goal: said.goal,
      ...(typeof said.projectId === "string" ? { projectId: said.projectId } : {}),
      ...(typeof said.agentId === "string" ? { agentId: said.agentId } : {}),
      ...(said.ai && typeof said.ai.agentId === "string" && said.ai.input ? { ai: said.ai } : {}),
      team: Array.isArray(said.team) ? said.team : [],
      files: [],
    };
  } catch {
    return EMPTY;
  }
}

export function devDraft(orgId: string): DevDraft {
  const now = drafts.get(orgId) ?? kept(orgId);
  drafts.set(orgId, now);
  return now;
}

export function changeDevDraft(orgId: string, patch: Partial<DevDraft>) {
  const next = { ...devDraft(orgId), ...patch };
  drafts.set(orgId, next);
  try {
    const { files: _, ...words } = next;
    sessionStorage.setItem(keyOf(orgId), JSON.stringify(words));
  } catch {
    // Storage off or full: the page still has it.
  }
  for (const read of readers) read();
}

/** Sent: the next one starts empty, on the same project with the same lead and the same AI. */
export function clearDevDraft(orgId: string) {
  const { projectId, agentId, ai, files } = devDraft(orgId);
  dropPreviews(files);
  changeDevDraft(orgId, { ...EMPTY, projectId, agentId, ai });
}

/** Another request starts from what is on screen, unless one is already being written. */
export function startDevDraft(orgId: string, from: Pick<DevDraft, "projectId" | "agentId">) {
  const now = devDraft(orgId);
  if (!now.goal.trim() && now.files.length === 0 && now.team.length === 0) changeDevDraft(orgId, from);
}

/** For tests: every draft of this page's life is forgotten. */
export const forgetDevDrafts = () => drafts.clear();

const subscribe = (read: () => void) => {
  readers.add(read);
  return () => void readers.delete(read);
};

export function useDevDraft(orgId: string) {
  const draft = useSyncExternalStore(subscribe, () => devDraft(orgId));
  const change = useCallback((patch: Partial<DevDraft>) => changeDevDraft(orgId, patch), [orgId]);
  return [draft, change] as const;
}

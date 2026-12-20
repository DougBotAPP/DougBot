import type { CookingCrewSetting, Mission, MissionEligibleAgent } from "@dougbot/client";

export function projectAgents(agents: MissionEligibleAgent[], folder: string) {
  return agents.filter(
    (a) => a.eligible && a.machine && a.executors.includes("agent") && a.projectFolders?.includes(folder),
  );
}

export function reviewedPlan(m: Mission, folder: string, agent: MissionEligibleAgent | undefined) {
  return (
    m.role === "owner" &&
    m.canAct &&
    m.status === "proposed" &&
    m.repoDir === folder &&
    m.machine?.online === true &&
    agent?.agentId === m.agentId &&
    agent.machine?.id === m.machine.id &&
    !m.needsComputer &&
    m.executor === "agent" &&
    m.machine.executors.includes("agent") &&
    m.commandApproval === "always" &&
    m.plan.total > 0 &&
    m.plan.total === m.plan.items.filter((i) => i.status !== "dropped").length
  );
}

export function boundFolder(
  project: { id: string; name: string } | undefined,
  bindings?: { projectId: string; folderId: string }[],
) {
  const legacy = project?.name.toLowerCase() ?? "";
  return (
    bindings?.find((row) => row.projectId === project?.id)?.folderId ??
    (/^(box|new)-[a-f0-9]{32}$/.test(legacy) ? "" : legacy)
  );
}

export function blockedReason(
  serverLimits: boolean,
  blocked: "agent" | "order" | "capacity" | "team" | undefined,
  index: number,
  active: number,
  capacity?: number,
) {
  if (serverLimits) return blocked;
  if (!capacity) return;
  return index > 0 ? "order" : active >= capacity ? "capacity" : undefined;
}

export const specialists = {
  frontend: "Pixel Ninja",
  backend: "Capitão Cache",
  qa: "Bug-Wan",
  tests: "Testenstein",
  review: "Mestre Commit",
  risks: "Doutor Firewall",
};
export type Role = keyof typeof specialists;
export const roles = Object.keys(specialists) as Role[];
export function toggleCrew(crew: Role[], role: Role): Role[] {
  if (crew.includes(role)) return crew.filter((member) => member !== role);
  return [...crew, role];
}

export type CrewSelection = Role[] | "auto";
export function crewPayload(
  enabled: boolean | undefined,
  crew: CrewSelection,
  existing = false,
  settings: CookingCrewSetting[] = [],
) {
  if (!enabled || existing) return {};
  const crewSettings = settings.filter((s) => crew === "auto" || crew.includes(s.specialty));
  const extra = crewSettings.length ? { crewSettings } : {};
  if (crew === "auto") return { autoCrew: true as const, ...extra };
  return crew.length ? { crew, ...extra } : {};
}

export function setRouting(
  setting: CookingCrewSetting,
  field: "model" | "effort",
  useJev: boolean,
): CookingCrewSetting {
  const other = field === "model" ? "effort" : "model";
  const keep = setting.jev === other || setting.jev === "both";
  return { ...setting, [field]: undefined, jev: useJev ? (keep ? "both" : field) : keep ? other : undefined };
}

export function showEditor(requested: boolean, draft: string, hasIssue: boolean, count: number) {
  return requested || !!draft.trim() || hasIssue || count === 0;
}

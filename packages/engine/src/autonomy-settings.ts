import type * as AppApi from "@dougbot/ui/app-api";

/**
 * An agent's autonomy settings (ADR 0131), apart from the brakes so the prompt's team list reads them without the
 * engine's message paths.
 */

/** A costly step: opening a PR or MR, installing packages, a long run (`LONG_STEPS` tool calls and more). */
export type CostKind = AppApi.CostKind;
export const COST_KINDS: readonly CostKind[] = ["pr", "install", "long"];

/** Tool calls an unrequested run makes before going on needs a go (`long`). */
export const LONG_STEPS = 40;

export type AutonomySettings = AppApi.AgentBrakes;

/**
 * Open by default (agents act on their own and call each other, admins narrow it): costly work nobody asked for goes
 * ahead and any agent may call any other. Projects split agents only once a person sets them (`otherProjects` reads
 * only then). The caps on parallel unrequested runs and PRs an hour stay: they stop a runaway, they forbid nothing.
 */
export const AUTONOMY_DEFAULTS: AutonomySettings = {
  costly: "go",
  go: [],
  never: [],
  maxUnrequested: 2,
  maxPrsPerHour: 3,
  callAgents: "all",
  callAgentIds: [],
  project: "",
  otherProjects: false,
};

const kinds = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.filter((k): k is CostKind => COST_KINDS.includes(k as CostKind)))] : [];
const count = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;

const fields = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
const projectOf = (value: unknown) => (typeof value === "string" ? value.trimStart().slice(0, 80).trimEnd() : "");

/** An agent's stored `autonomy` read with the defaults; anything malformed is the default. */
export function autonomySettings(raw: unknown): AutonomySettings {
  const r = fields(raw);
  const d = AUTONOMY_DEFAULTS;
  return {
    costly: r.costly === "ask" ? "ask" : "go",
    go: kinds(r.go),
    never: kinds(r.never),
    maxUnrequested: count(r.maxUnrequested, 1, 20, d.maxUnrequested),
    maxPrsPerHour: count(r.maxPrsPerHour, 0, 50, d.maxPrsPerHour),
    callAgents: r.callAgents === "some" || r.callAgents === "none" ? r.callAgents : "all",
    callAgentIds: Array.isArray(r.callAgentIds)
      ? [...new Set(r.callAgentIds.filter((id): id is string => typeof id === "string"))].slice(0, 200)
      : [],
    project: projectOf(r.project),
    otherProjects: r.otherProjects === true,
  };
}

/**
 * What to store for settings a person set (`raw`): only the fields it holds, each normalized. A field nobody chose
 * stays out, so it follows `AUTONOMY_DEFAULTS` when they change instead of keeping the default of the day it was saved.
 */
export function chosenAutonomy(raw: Record<string, unknown>): Partial<AutonomySettings> {
  const all = autonomySettings(raw);
  return Object.fromEntries(Object.entries(all).filter(([k]) => Object.hasOwn(raw, k) && raw[k] !== undefined));
}

/**
 * Whether two agents are a supervisor and its report, either way round ("Responde a", ADR 0148 addendum): they may
 * always call each other, whatever their lists say. Who may talk to an agent (its audience) still applies.
 */
export const inLine = (
  a: { id: string; reportsToAgentId?: string | null },
  b: { id: string; reportsToAgentId?: string | null },
) => a.reportsToAgentId === b.id || b.reportsToAgentId === a.id;

/** Resolve the caller's settings once per roster. Only the project matters on the receiving side. */
export function callsFrom(from: unknown) {
  const f = autonomySettings(from);
  const allowed = f.callAgents === "some" ? new Set(f.callAgentIds) : null;
  return (id: string, autonomy: unknown) => {
    if (f.callAgents === "none" || (allowed && !allowed.has(id))) return false;
    if (f.otherProjects || !f.project) return true;
    const project = projectOf(fields(autonomy).project);
    return !project || f.project === project;
  };
}

export function mayCall(from: unknown, to: { id: string; autonomy: unknown }): boolean {
  return callsFrom(from)(to.id, to.autonomy);
}

import { readFileSync } from "node:fs";
import { type Executor, rowsOf, schema, sql } from "@dougbot/db";
import { ForbiddenError } from "../errors";

// Private, operator-pinned split between the model host and the project runner.
// No agent or account is reassigned. An invalid binding must never fall back.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function cookingConfig() {
  const raw = process.env.DOUG_COOKING_TARGET;
  if (!raw) return null;
  const { orgId, ownerId, machineId, modelHost, agents, repos, catalog: enabled } = JSON.parse(raw);
  const strings = (v: unknown, re: RegExp): v is string[] =>
    Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && re.test(x));
  if (
    !strings([orgId, machineId, modelHost], uuid) ||
    machineId === modelHost ||
    typeof ownerId !== "string" ||
    !ownerId ||
    !strings(agents, uuid) ||
    !strings(repos, /^[a-z0-9][a-z0-9-]{0,79}$/)
  )
    throw new Error("Invalid Cooking target");
  const bridge = enabled === true ? "/run/cooking" : "";
  const catalog: { id: string; name: string; ready: boolean }[] = [];
  if (bridge) {
    try {
      const data = JSON.parse(readFileSync(`${bridge}/catalog.json`, "utf8"));
      if (Array.isArray(data))
        for (const d of data) {
          if (
            typeof d?.id === "string" &&
            /^(box|new)-[a-f0-9]{32}$/.test(d.id) &&
            typeof d.name === "string" &&
            d.name.length <= 256
          )
            catalog.push({ id: d.id, name: d.name, ready: d.ready === true });
        }
    } catch {
      /* No host catalog: only the operator-pinned roots remain available. */
    }
  }
  return {
    bridge,
    catalog,
    legacy: repos,
    orgId: String(orgId),
    ownerId,
    machineId: String(machineId),
    modelHost: String(modelHost),
    agents,
    repos: [...repos, ...catalog.filter((d) => d.ready).map((d) => d.id)],
  };
}
export function cookingAgent(orgId: string, agentId: string) {
  const c = cookingConfig();
  return c?.orgId === orgId && c.agents.includes(agentId) ? c : null;
}
export async function cookingTarget(db: Executor, orgId: string, agentId: string, ownerId: string) {
  const c = cookingAgent(orgId, agentId);
  if (!c) return null;
  if (ownerId !== c.ownerId) throw new ForbiddenError();
  const [ok] = rowsOf<{ id: string }>(
    await db.execute(sql`select a.id from ${schema.agents} a
 join ${schema.machines} h on h.id=a.machine_id and h.org_id=a.org_id
 join ${schema.machines} m on m.id=${c.machineId}::uuid and m.org_id=a.org_id
 where a.org_id=${orgId}::uuid and a.id=${agentId}::uuid and a.archived_at is null
 and a.owner_user_id=${ownerId} and a.brain='codex' and a.brain_account_id is not null
 and h.id=${c.modelHost}::uuid and h.paired_by_user_id=${ownerId} and h.deleted_at is null
 and m.paired_by_user_id=${ownerId} and m.deleted_at is null and m.kind='connected' and m.exec_allowed`),
  );
  if (!ok) throw new ForbiddenError();
  return c;
}
type Mission = {
  id: string;
  orgId: string;
  agentId: string;
  ownerId: string | null;
  machineId: string | null;
  executor: string;
  repoDir: string | null;
  commandApproval: string;
};
export async function cookingScope(db: Executor, m: Mission) {
  if (m.machineId !== cookingConfig()?.machineId) return {};
  const c = await cookingTarget(db, m.orgId, m.agentId, m.ownerId ?? "");
  if (!c || m.executor !== "agent" || !c.repos.includes(m.repoDir ?? "") || m.commandApproval !== "always")
    throw new ForbiddenError();
  return { cookingMissionId: m.id };
}

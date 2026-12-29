import type { Database } from "@dougbot/db";
import { getAgentCached } from "../agents";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { connectorGrantValidator } from "../connectors/connections";
import { ConflictError, NotFoundError } from "../errors";
import { cloneOnMachine } from "../git/machine";
import { gitAccess } from "../git/proxy";
import { CONNECTOR_ALL, freshGrantedKeys, type GrantValidator, listAgentScopes, setAgentScopes } from "../tools/scopes";
import type { DevDeps } from "./folder";
import { DevGitHubError, devGitHub, githubConnection } from "./github";

/**
 * The project a request is about, ready before the agent plans (docs/adr/doug-0217-dev-area.md): its repository
 * downloaded (or brought up to date) in the agent's folder. What is missing is said to the person then, with its fix,
 * instead of found out by the agent halfway through.
 */

/** The person waits on the form: past this the download goes on there, and asking again finds it done. */
const WAIT_SECONDS = 90;

const wholeConnection: GrantValidator = (db, orgId, grant) =>
  grant.scope === CONNECTOR_ALL ? Promise.resolve(null) : connectorGrantValidator(db, orgId, grant);

/** The workspace's GitHub given whole to the agent, by who manages it, as its page does. */
async function giveGitHub(db: Database, userId: string, orgId: string, agentId: string) {
  const [connection, held] = await Promise.all([githubConnection(db, orgId), listAgentScopes(db, orgId, agentId)]);
  if (!connection) throw new DevGitHubError("not_connected", "GitHub isn't connected to this workspace");
  const grant = { connectionId: connection.id, scope: CONNECTOR_ALL };
  await setAgentScopes(db, userId, orgId, agentId, [...held, grant], wholeConnection);
  await recordAudit(db, {
    orgId,
    ...actingFor(userId),
    action: "agent.access_changed",
    target: { type: "agent", id: agentId },
    details: { added: [`${connection.label}: ${CONNECTOR_ALL}`], reason: "dev_request" },
  });
}

/** `createMission` calls it once the person was allowed to give this agent work. */
export async function devProject(
  deps: DevDeps,
  userId: string,
  orgId: string,
  input: { agentId: string; repo: string; giveAccess?: boolean },
): Promise<{ repo: string; repoDir: string | null }> {
  const { db, hub } = deps.missions;
  const at = { orgId, agentId: input.agentId };
  const agent = await getAgentCached(db, orgId, input.agentId);
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  const reach = async () => {
    const [github, connection, granted] = await Promise.all([
      devGitHub(deps.github, at, input.repo, "read"),
      githubConnection(db, orgId),
      freshGrantedKeys(db, orgId, input.agentId),
    ]);
    if (!connection || !gitAccess(granted, connection.id).read) {
      throw new DevGitHubError("no_access", "This agent can't download code from GitHub");
    }
    return github;
  };
  const github = await reach().catch(async (e) => {
    if (!input.giveAccess || !(e instanceof DevGitHubError) || e.miss !== "no_access") throw e;
    await giveGitHub(db, userId, orgId, input.agentId);
    return reach();
  });
  // Without a computer the mission says so itself.
  if (!hub || !agent.machineId) return { repo: github.repo, repoDir: null };
  const { app, http } = deps.github;
  const got = await cloneOnMachine(
    { db, hub, git: deps.git, github: app ? { app, http } : null },
    { ...at, machineId: agent.machineId, scope: { id: agent.id, handle: agent.handle, name: agent.name } },
    { repo: github.repo, waitSeconds: WAIT_SECONDS },
  ).catch((e: unknown) => {
    const why = e instanceof Error ? e.message : String(e);
    throw new ConflictError(why, "dev.folder", { why });
  });
  if (got.status === "cloning") throw new ConflictError("The project is still downloading", "dev.downloading");
  // One that is there and couldn't be updated still works from what it has.
  if (got.status === "failed" && !got.head) {
    const why = got.message || "The project couldn't be downloaded";
    throw new ConflictError(why, "dev.folder", { why });
  }
  return { repo: github.repo, repoDir: got.dir };
}

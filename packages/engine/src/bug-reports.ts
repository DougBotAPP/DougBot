import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { openDm } from "./dms";
import { getMembership, joinOrganization } from "./organizations";

const { agents, organizations } = schema;

/**
 * Report a bug (docs/adr/doug-0064-report-a-bug.md): `/reportabug` is a door into one workspace the operator set aside
 * (`BUG_REPORTS_ORG_ID`) and one agent there (`BUG_REPORTS_AGENT_ID`) that fixes what people report. Whoever signs in
 * and sends a report joins that workspace as a plain member, and the report goes to their own DM with the agent, so
 * the agent's work shows there as any conversation's does and nobody reads another's reports.
 */
export interface BugReportDesk {
  orgId: string;
  agentId: string;
}

/** The desk this server keeps, or null when the operator set none (both ids are needed). */
export function bugReportDesk(config: {
  BUG_REPORTS_ORG_ID?: string | undefined;
  BUG_REPORTS_AGENT_ID?: string | undefined;
}): BugReportDesk | null {
  const orgId = config.BUG_REPORTS_ORG_ID;
  const agentId = config.BUG_REPORTS_AGENT_ID;
  return orgId && agentId ? { orgId, agentId } : null;
}

/** What the page shows before anything is sent: who answers, and whether the person is already in. */
export interface BugReportDeskView {
  agent: { id: string; name: string; handle: string };
  workspace: { id: string; name: string };
  member: boolean;
}

/** The desk as the page shows it, or null when its agent or workspace is gone (archived, deleted). */
export async function bugReportDeskView(
  db: Database,
  desk: BugReportDesk,
  userId: string,
): Promise<BugReportDeskView | null> {
  const [row] = await db
    .select({
      agentId: agents.id,
      agentName: agents.name,
      handle: agents.handle,
      orgId: organizations.id,
      orgName: organizations.name,
    })
    .from(agents)
    .innerJoin(organizations, eq(organizations.id, agents.orgId))
    .where(and(eq(agents.id, desk.agentId), eq(agents.orgId, desk.orgId), isNull(agents.archivedAt)));
  if (!row) return null;
  return {
    agent: { id: row.agentId, name: row.agentName, handle: row.handle },
    workspace: { id: row.orgId, name: row.orgName },
    member: (await getMembership(db, userId, desk.orgId)) !== null,
  };
}

/**
 * Opens a report: the person joins the desk's workspace as a member (kept as they are when already in; a full or
 * closed workspace refuses, as any join does) and gets their DM with the agent, opened as they would open it, so the
 * agent's audience still decides. The page then uploads the files to that DM and posts the report there.
 */
export async function openBugReport(
  deps: { db: Database; pubsub?: PubSub },
  desk: BugReportDesk,
  userId: string,
): Promise<{ orgId: string; agentId: string; channelId: string }> {
  const { db } = deps;
  if (!(await getMembership(db, userId, desk.orgId))) {
    await db.transaction((tx) => joinOrganization(tx, desk.orgId, userId, "member"));
  }
  const channel = await openDm(db, userId, desk.orgId, { agentId: desk.agentId }, { pubsub: deps.pubsub });
  return { orgId: desk.orgId, agentId: desk.agentId, channelId: channel.id };
}

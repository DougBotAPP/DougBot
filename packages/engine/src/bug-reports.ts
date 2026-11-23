import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { caches } from "./cache";
import { openDm, personAgentDmKey } from "./dms";
import { can, getMembership, joinOrganization, type Membership } from "./organizations";

const { agents, channels, organizations, users } = schema;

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

/**
 * For whoever only reports, the desk's workspace is not a workspace of theirs: the page is all they see of it, so the
 * apps don't list it (`GET /me`). Its owner and whoever manages its agents keep it, to follow the reports there.
 */
export function hidesBugDesk(
  desk: BugReportDesk | null,
  membership: Pick<Membership, "orgId" | "role" | "permissions">,
): boolean {
  return (
    desk !== null && membership.orgId === desk.orgId && membership.role !== "owner" && !can(membership, "manage_agents")
  );
}

/** What the page shows before anything is sent: who answers, whether the person is in, and their conversation. */
export interface BugReportDeskView {
  agent: { id: string; name: string; handle: string };
  workspace: { id: string; name: string };
  member: boolean;
  /** The person's DM with the agent, where their reports went; null before the first. */
  channelId: string | null;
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
  const member = (await getMembership(db, userId, desk.orgId)) !== null;
  const [dm] = member
    ? await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.orgId, desk.orgId), eq(channels.dmKey, personAgentDmKey(userId, desk.agentId))))
    : [];
  return {
    agent: { id: row.agentId, name: row.agentName, handle: row.handle },
    workspace: { id: row.orgId, name: row.orgName },
    member,
    channelId: dm?.id ?? null,
  };
}

/**
 * Who reported, as the DM's topic, which the agent reads with the conversation (`context.ts`): the name and the address
 * the person signed in with, so the agent makes them the author of its commits and names them in the pull request
 * (docs/adr/doug-0064-report-a-bug.md, addendum "the reporter signs"). Git's own form, `Name <address>`.
 */
export function reporterTopic(person: { name: string; email: string }): string {
  const name = person.name.replace(/[<>\n\r]/g, " ").trim() || person.email;
  return `Bug report by: ${name} <${person.email}>`;
}

/**
 * Opens a report: the person joins the desk's workspace as a member (kept as they are when already in; a full or
 * closed workspace refuses, as any join does) and gets their DM with the agent, opened as they would open it, so the
 * agent's audience still decides. Its topic says who reported (`reporterTopic`). The page then uploads the files to that
 * DM and posts the report there.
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
  const [person] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId));
  const topic = person ? reporterTopic(person) : null;
  // Kept in step with the account: a name changed since the last report signs the next commits.
  if (topic && channel.topic !== topic) {
    await db
      .update(channels)
      .set({ topic })
      .where(and(eq(channels.orgId, desk.orgId), eq(channels.id, channel.id)));
    caches.channels.delete(`${desk.orgId}:${channel.id}`);
  }
  return { orgId: desk.orgId, agentId: desk.agentId, channelId: channel.id };
}

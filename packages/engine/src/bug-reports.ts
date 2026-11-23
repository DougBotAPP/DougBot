import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, eq, isNull, like, schema } from "@dougbot/db";
import { caches } from "./cache";
import { openDm, personAgentDmKey } from "./dms";
import { can, getMembership, joinOrganization, type Membership } from "./organizations";

const { agents, channels, messages, organizations, users } = schema;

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

/** The repository the desk's agent fixes, and whose pull requests the page lists (public: GitHub reads it without a key). */
export const BUG_REPORTS_REPO = "DougBotAPP/dougbot";

/**
 * A pull request the agent opened for the person, as the page lists it (docs/adr/doug-0064-report-a-bug.md, addendum
 * "my pull requests"): `state` from GitHub (`unknown` when GitHub didn't answer), and `deployed` whether this server
 * runs a commit that has its merge (null when it can't say: not merged, or the server doesn't know its own commit).
 */
export interface ReportPull {
  number: number;
  url: string;
  title: string | null;
  state: "open" | "closed" | "merged" | "unknown";
  mergedAt: string | null;
  deployed: boolean | null;
  /** When the agent first linked it in the conversation. */
  linkedAt: string;
}

const PULL_LINK = new RegExp(`https://github\\.com/${BUG_REPORTS_REPO.replace("/", "\\/")}/pull/(\\d+)`, "gi");

/** What GitHub said about a pull request, kept a while: GitHub's public API takes 60 calls an hour from one address. */
const pullCache = new Map<string, { at: number; value: unknown }>();
const PULL_TTL_MS = 2 * 60_000;

async function gitHubJson<T>(fetcher: typeof fetch, path: string, keepFor = PULL_TTL_MS): Promise<T | null> {
  const hit = pullCache.get(path);
  if (hit && Date.now() - hit.at < keepFor) return hit.value as T | null;
  let value: T | null = null;
  try {
    const res = await fetcher(`https://api.github.com/repos/${BUG_REPORTS_REPO}${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "dougbot-bug-reports" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return hit ? (hit.value as T | null) : null;
    value = (await res.json()) as T;
  } catch {
    return hit ? (hit.value as T | null) : null;
  }
  pullCache.set(path, { at: Date.now(), value });
  return value;
}

/** Forgets what GitHub said, for tests. */
export function clearReportPullCache() {
  pullCache.clear();
}

/**
 * The pull requests the desk's agent linked in the person's DM, every session of it, newest first, each with what
 * GitHub says of it and whether it reached this server: merged, and the commit this server runs (`DOUG_COMMIT`)
 * already holds its merge commit (GitHub's compare says the running commit is ahead of it or the same). Empty before
 * the first report.
 */
export async function bugReportPulls(
  deps: { db: Database; fetch?: typeof fetch },
  desk: BugReportDesk,
  userId: string,
  runningCommit: string | null | undefined,
): Promise<ReportPull[]> {
  const { db } = deps;
  const fetcher = deps.fetch ?? fetch;
  const [dm] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.orgId, desk.orgId), eq(channels.dmKey, personAgentDmKey(userId, desk.agentId))));
  if (!dm) return [];
  const rows = await db
    .select({ body: messages.body, createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, desk.orgId),
        eq(messages.channelId, dm.id),
        eq(messages.authorType, "agent"),
        like(messages.body, "%/pull/%"),
      ),
    )
    .orderBy(asc(messages.createdAt));
  const linked = new Map<number, string>();
  for (const row of rows) {
    for (const hit of row.body.matchAll(PULL_LINK)) {
      const n = Number(hit[1]);
      if (!linked.has(n)) linked.set(n, row.createdAt.toISOString());
    }
  }
  const pulls = await Promise.all(
    [...linked].map(async ([n, linkedAt]): Promise<ReportPull> => {
      const url = `https://github.com/${BUG_REPORTS_REPO}/pull/${n}`;
      const pr = await gitHubJson<{
        title?: string;
        state?: string;
        merged_at?: string | null;
        merge_commit_sha?: string | null;
      }>(fetcher, `/pulls/${n}`);
      if (!pr) return { number: n, url, title: null, state: "unknown", mergedAt: null, deployed: null, linkedAt };
      const merged = Boolean(pr.merged_at);
      const state = merged ? "merged" : pr.state === "open" ? "open" : "closed";
      let deployed: boolean | null = null;
      if (merged && pr.merge_commit_sha && runningCommit) {
        // A merge reached is reached for good: kept until the server restarts with another commit.
        const compare = await gitHubJson<{ status?: string }>(
          fetcher,
          `/compare/${pr.merge_commit_sha}...${runningCommit}`,
          Number.POSITIVE_INFINITY,
        );
        deployed = compare?.status ? compare.status === "ahead" || compare.status === "identical" : null;
      }
      return { number: n, url, title: pr.title ?? null, state, mergedAt: pr.merged_at ?? null, deployed, linkedAt };
    }),
  );
  return pulls.sort((a, b) => b.linkedAt.localeCompare(a.linkedAt));
}

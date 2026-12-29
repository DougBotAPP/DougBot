import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, eq, or, schema, sql } from "@dougbot/db";
import { openPersonAgentDm } from "./dms";
import { publishMessageCreated } from "./events";
import { insertMessage, messageView } from "./messages";
import { notifyMessage } from "./notification-producers";

const { agents, organizationMembers, users } = schema;

/**
 * The person an agent tells, in private, that a change a client asked for is done and back with the client
 * (docs/adr/doug-0105-client-portal-loop.md §3): the agent's owner, else the person its run works for, else the
 * workspace's owner. Null when none is a member any more.
 */
export async function loopPersonOf(db: Database, orgId: string, agentId: string, behind: string | null) {
  const ownerSubquery = sql`(select ${agents.ownerUserId} from ${agents} where ${agents.orgId} = ${orgId} and ${agents.id} = ${agentId} limit 1)`;
  const cond = behind
    ? or(
        sql`${organizationMembers.userId} = ${ownerSubquery}`,
        eq(organizationMembers.userId, behind),
        eq(organizationMembers.role, "owner"),
      )
    : or(sql`${organizationMembers.userId} = ${ownerSubquery}`, eq(organizationMembers.role, "owner"));
  const priority = behind
    ? sql<number>`case when ${organizationMembers.userId} = ${ownerSubquery} then 0 when ${organizationMembers.userId} = ${behind} then 1 else 2 end`
    : sql<number>`case when ${organizationMembers.userId} = ${ownerSubquery} then 0 else 2 end`;
  const [found] = await db
    .select({ userId: organizationMembers.userId, locale: users.locale })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.orgId, orgId), cond))
    .orderBy(priority, asc(organizationMembers.createdAt))
    .limit(1);
  return found ?? null;
}

export interface NewVersionUp {
  orgId: string;
  agentId: string;
  /** The conversation the agent's run is in: a run already in the person's private conversation says it there. */
  runChannelId: string;
  /** The person the run works for (`personBehindCall`). */
  behind: string | null;
  clientName: string;
  title: string;
  version: number | null;
  link: string | null;
  note: string | null;
}

export function newVersionLine(locale: string | null | undefined, up: NewVersionUp) {
  const v = up.version ? ` V${up.version}` : "";
  const at = up.link ? ` ${up.link}` : "";
  const changed = up.note?.trim();
  if (locale?.startsWith("pt")) {
    return (
      `${up.clientName} pediu ajuste em "${up.title}". Já fiz e mandei a nova versão${v} para aprovar.${at}` +
      (changed ? `\nO que mudou: ${changed}` : "")
    );
  }
  return (
    `${up.clientName} asked for a change on "${up.title}". It's done, and the new version${v} is with them to approve.${at}` +
    (changed ? `\nWhat changed: ${changed}` : "")
  );
}

/**
 * The agent's one line to its person, in their private conversation, once it put a new version up at the client's
 * request (doug-0105 §3): written by code as the agent, outside any run, so it wakes nobody. Nothing is written when
 * the run is already in that conversation (the agent answers there itself) or nobody can be told.
 */
export async function tellNewVersionUp(deps: { db: Database; pubsub?: PubSub }, up: NewVersionUp) {
  const person = await loopPersonOf(deps.db, up.orgId, up.agentId, up.behind);
  if (!person) return null;
  const dm = await openPersonAgentDm(deps.db, up.orgId, person.userId, up.agentId);
  if (dm.id === up.runChannelId) return null;
  const message = await insertMessage(deps.db, {
    orgId: up.orgId,
    channelId: dm.id,
    author: { type: "agent", agentId: up.agentId, runId: null, hop: 0, stretchId: null },
    body: newVersionLine(person.locale, up),
    meta: { portalVersionUp: { client: up.clientName, version: up.version } },
  });
  if (deps.pubsub) {
    await publishMessageCreated(deps.pubsub, messageView(message));
    await notifyMessage({ db: deps.db, pubsub: deps.pubsub }, up.orgId, message.id).catch(() => undefined);
  }
  return message;
}

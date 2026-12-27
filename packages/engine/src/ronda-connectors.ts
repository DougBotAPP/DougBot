import { and, type Database, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import type { ProactiveTopic } from "@dougbot/ui/proactivity";
import { ACCESS_COLUMNS, canTalkTo, managesRoutinesOf, speakerOf } from "./audience";
import { UUID } from "./authority";
import type { ConnectorConnection } from "./connectors/connections";
import { customScope, isCustom } from "./connectors/custom";
import { exposedToolName } from "./connectors/mcp";
import type { McpEvent } from "./connectors/mcp-events";
import { presetForServer } from "./connectors/presets";
import { sha256 } from "./crypto";
import { agentRepositoryList, parseRepo, repoInList } from "./git/repos";
import { signedByAgent } from "./git/signature";
import { can, getMembership, type Membership } from "./organizations";
import { isRightHand } from "./right-hand";
import type { RondaSignal } from "./ronda-changes";
import { workRefusal } from "./standing";
import { carriesCredential } from "./tool-detail";
import { freshGrantedKeys, grantKey, isAllowed, toolAccess } from "./tools/scopes";

const { agents, connectorConnections: connections, githubAppInstallations: installs, outbox } = schema;
const KIND = "connector.signal";
const receiptPrefix = (orgId: string) => `${KIND}:${orgId}:`;
const digest = (...parts: unknown[]) => sha256(JSON.stringify(parts));
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
type Subscription = typeof schema.mcpEventSubscriptions.$inferSelect;
const accountFields = {
  serverUrl: connections.serverUrl,
  accountId: connections.accountId,
  composioAccountId: connections.composioAccountId,
  ownerUserId: connections.ownerUserId,
};
type Account = Pick<ConnectorConnection, keyof typeof accountFields>;
const accountStamp = (a: Account) => digest(a.serverUrl, a.accountId, a.composioAccountId, a.ownerUserId);

// As in saidOnce, a completed receipt can never start a job. Keep only the fact needed
// for the private notice. Normal outbox retention clears it. A close wins even out of order.
async function remember(
  db: Executor,
  orgId: string,
  identity: string,
  payload: Record<string, unknown> | null,
  now?: Date,
) {
  const receipt = db.insert(outbox).values({
    orgId,
    kind: KIND,
    status: "done",
    createdAt: now,
    completedAt: now ?? sql`now()`,
    dedupeKey: receiptPrefix(orgId) + identity,
    payload: payload ?? {},
  });
  if (payload) await receipt.onConflictDoNothing();
  else await receipt.onConflictDoUpdate({ target: outbox.dedupeKey, set: { payload: {} } });
}

/** Only after signature verification, for the GitHub App or a workspace repository webhook. */
export async function noteGitHubPull(
  db: Database,
  payload: Record<string, unknown>,
  endpoint?: Pick<typeof schema.webhookEndpoints.$inferSelect, "orgId" | "id" | "createdByUserId">,
) {
  const { action } = payload;
  if (action !== "opened" && action !== "closed") return;
  const pr = object(payload.pull_request);
  const number = pr.number;
  const name = object(payload.repository).full_name;
  const repo = typeof name === "string" && parseRepo(name);
  if (
    !positive(number) ||
    !repo ||
    name !== `${repo.owner}/${repo.repo}` ||
    !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(repo.owner) ||
    carriesCredential(name) ||
    repo.repo === "." ||
    repo.repo === ".."
  )
    return;
  if (
    action === "opened" &&
    (pr.draft === true ||
      pr.state === "closed" ||
      object(payload.sender).type === "Bot" ||
      (typeof pr.body === "string" && signedByAgent(pr.body)))
  )
    return;

  const installationId = object(payload.installation).id;
  const [binding] = endpoint
    ? [endpoint]
    : positive(installationId)
      ? await db
          .select({ id: installs.id, orgId: installs.orgId, createdByUserId: installs.createdByUserId })
          .from(installs)
          .where(
            and(
              eq(installs.installationId, installationId),
              isNull(installs.suspendedAt),
              sql`lower(${installs.accountLogin}) = ${repo.owner.toLowerCase()}`,
            ),
          )
      : [];
  if (!binding?.createdByUserId) return;
  const { orgId, createdByUserId } = binding;
  const [connection] = await db
    .select({ id: connections.id, ...accountFields })
    .from(connections)
    .where(
      and(
        eq(connections.orgId, orgId),
        eq(connections.connector, "github"),
        eq(connections.status, "active"),
        isNull(connections.ownerUserId),
        isNull(connections.revokedAt),
        endpoint
          ? and(eq(connections.createdByUserId, createdByUserId), sql`${connections.authType} <> 'github_app'`)
          : undefined,
      ),
    );
  if (!connection) return;
  // The same pull can arrive via GitHub mail. Its event key is shared across sources.
  const key = digest("github", name.toLowerCase(), number);
  await remember(
    db,
    orgId,
    key,
    action === "closed"
      ? null
      : {
          type: endpoint ? "hook" : "app",
          binding: binding.id,
          connection: connection.id,
          account: accountStamp(connection),
          person: digest(createdByUserId),
          repo: name,
          number,
          key,
        },
  );
}

const word = (v: unknown) => (typeof v === "string" && v.length <= 100 ? v.toLowerCase() : "");
const priority = (v: Record<string, unknown>) =>
  v.vip === true ||
  v.important === true ||
  v.is_vip === true ||
  ["urgent", "high", "critical", "vip", "important"].includes(word(v.priority)) ||
  word(v.tier) === "vip";

/** Use structured priority and event fields only. A log message or a mention of VIP in free text means nothing. */
function clientEvent(e: McpEvent) {
  const data = object(e.params.item ?? e.params.data ?? e.params);
  const client = data.customer ?? data.client ?? data.contact;
  const ticket = object(data.ticket);
  const lead = object(data.lead);
  const kind = word(data.type ?? data.event ?? data.kind ?? e.params.type ?? e.params.event ?? e.method);
  const status = word(data.status ?? ticket.status ?? lead.status);
  const ticketId = ticket.id ?? data.ticket_id ?? data.ticketId;
  const ticketKey =
    positive(ticketId) || (typeof ticketId === "string" && ticketId.length > 0 && ticketId.length <= 200)
      ? digest(e.connectionId, "ticket", String(ticketId))
      : undefined;
  if (
    ticketKey &&
    (data.resolved === true ||
      ["closed", "resolved", "solved"].includes(status) ||
      /(?:^|[./_])tickets?[./_](?:closed|solved|resolved)$/.test(kind))
  )
    return { type: "closed", ticketKey };
  if (!priority(data) && !priority(object(client)) && !priority(ticket) && !priority(lead)) return;
  if (
    data.fromMe === true ||
    data.resolved === true ||
    data.answered === true ||
    ["outgoing", "outbound"].includes(word(data.direction)) ||
    ["closed", "resolved", "solved", "archived", "spam", "won", "lost"].includes(status)
  )
    return;
  if (/(?:^|[./_])leads?(?:[./_](?:created|new|received))?$/.test(kind)) return { type: "lead" };
  if (/(?:^|[./_])tickets?(?:[./_](?:created|new|opened|received))?$/.test(kind)) return { type: "ticket", ticketKey };
  if (
    /(?:^|[./_])messages?(?:[./_](?:new|created|received|inbound))?$/.test(kind) &&
    (client || data.customer_id || data.client_id || /(?:client|customer)[./_]/.test(kind))
  )
    return { type: "client" };
  return null;
}

const subscriptionStamp = (sub: Pick<Subscription, "method" | "filter" | "pollTool" | "resourceUri">) =>
  digest(sub.method, sub.filter, sub.pollTool, sub.resourceUri);

/** Reuse only an event already admitted by the MCP subscription's filter and read check. */
export async function noteMcpClient(
  db: Database,
  connection: ConnectorConnection,
  sub: Subscription,
  e: McpEvent,
  dedupeKey: string,
  agentId: string,
) {
  const person = connection.ownerUserId ?? connection.createdByUserId;
  if (!person || !isCustom(connection) || connection.status !== "active" || connection.revokedAt) return;
  const event = clientEvent(e);
  if (!event) return;
  const key = event.ticketKey ?? digest(dedupeKey);
  await remember(
    db,
    connection.orgId,
    digest(sub.id, key),
    event.type === "closed"
      ? null
      : {
          type: event.type,
          key,
          agent: agentId,
          connection: connection.id,
          account: accountStamp(connection),
          binding: sub.id,
          person: digest(person),
          subscription: subscriptionStamp(sub),
        },
    e.receivedAt,
  );
}

interface Viewer {
  orgId: string;
  agentId: string;
  personId: string;
}

interface Receipt extends Account {
  id: string;
  connection: string;
  prefix: string;
  method: string;
  filter: Subscription["filter"];
  pollTool: string | null;
  resourceUri: string | null;
  payload: Record<string, unknown>;
}

// Recheck the binding that actually delivered this event. A replacement connection, a
// changed subscription or a change to the app's repository selection invalidates old facts.
async function receipts(db: Executor, q: Viewer, window: { since: Date; now: Date } | { id: string }) {
  const { orgId, personId, agentId } = q;
  // The unique dedupe-key index covers this workspace's hex keys even on the first scan
  // after an update. Don't walk a week of all the server's unrelated jobs for each user.
  const prefix = receiptPrefix(orgId);
  const within =
    "id" in window
      ? sql`o.id=${window.id}`
      : sql`o.dedupe_key>=${prefix} and o.dedupe_key<${`${prefix}g`}
      and o.created_at>=${window.since} and o.created_at<${window.now}`;
  const rows = rowsOf<Receipt>(
    await db.execute(sql`
    select o.id, o.payload, c.id as connection, c.tool_prefix as prefix, c.server_url as "serverUrl",
      c.account_id as "accountId", c.composio_account_id as "composioAccountId", c.owner_user_id as "ownerUserId",
      s.method, s.filter, s.poll_tool as "pollTool", s.resource_uri as "resourceUri"
    from outbox o
    join connector_connections c on c.org_id=o.org_id and c.id::text=o.payload->>'connection'
      and c.revoked_at is null and c.status='active'
    left join mcp_event_subscriptions s on s.org_id=c.org_id and s.connection_id=c.id
      and s.id::text=o.payload->>'binding' and s.active
    where o.org_id=${orgId} and o.kind=${KIND} and o.status='done' and o.payload->>'person'=${digest(personId)}
      and ${within}
      and not exists (select 1 from organization_members m where m.org_id=o.org_id and m.user_id=${personId}
        and m.team_week->'declinedReviews' ? c.id::text)
      and (
        (c.connector='github' and c.owner_user_id is null and (
          (o.payload->>'type'='app' and exists (
            select 1 from github_app_installations i where i.org_id=c.org_id and i.id::text=o.payload->>'binding'
            and i.created_by_user_id=${personId} and i.suspended_at is null and i.updated_at<=o.created_at))
          or (o.payload->>'type'='hook' and c.created_by_user_id=${personId} and c.auth_type<>'github_app' and exists (
            select 1 from webhook_endpoints w where w.org_id=c.org_id and w.id::text=o.payload->>'binding'
            and w.provider='github' and w.created_by_user_id=${personId} and w.revoked_at is null
            and (w.secret_set_at is null or w.secret_set_at<=o.created_at)))
        ))
        or (c.connector like 'custom:%' and coalesce(c.owner_user_id,c.created_by_user_id)=${personId}
          and o.payload->>'type' in ('client','ticket','lead') and o.payload->>'agent'=${agentId}
          and exists (select 1 from routines r where r.org_id=c.org_id and r.id=s.routine_id and r.active
            and r.deleted_at is null and r.agent_id=${agentId} and r.created_by_user_id=${personId}
            and r.trigger_type='event' and r.event='mcp.event')
          and (s.poll_tool is null or exists (select 1 from custom_tools t where t.org_id=c.org_id and t.connection_id=c.id
            and t.name=s.poll_tool and t.removed_at is null and t.access='read' and not t.sensitive and not coalesce(t.destructive_hint,false))))
      )
    order by o.created_at desc, o.id desc limit 50`),
  );
  if (!rows.length) return [];

  const [member, [agent], keys] = await Promise.all([
    getMembership(db, personId, orgId),
    db
      .select({ ...ACCESS_COLUMNS, builtin: agents.builtin })
      .from(agents)
      .where(
        and(
          eq(agents.orgId, orgId),
          eq(agents.id, agentId),
          isNull(agents.archivedAt),
          isNull(agents.deletedAt),
          isNull(agents.operatorHoldAt),
        ),
      ),
    freshGrantedKeys(db, orgId, agentId),
  ]);
  if (
    !agent ||
    !member ||
    !can(member, "read") ||
    !can(member, "post") ||
    workRefusal(member.standing) ||
    !canTalkTo(agent, personId, speakerOf(member)) ||
    (!isRightHand(agent) && !managesRoutinesOf(agent, personId, member))
  )
    return [];
  const repos = rows.some((r) => r.payload.repo) ? await agentRepositoryList(db, orgId, agentId) : [];
  return rows.filter((r) => {
    const { type, repo, number, key } = r.payload;
    if (typeof key !== "string" || r.payload.account !== accountStamp(r)) return false;
    if (type === "app" || type === "hook") {
      const parsed = typeof repo === "string" && parseRepo(repo);
      return (
        positive(number) &&
        parsed &&
        repoInList(repos, parsed.owner, parsed.repo) &&
        isAllowed(
          toolAccess(keys, {
            connectionId: r.connection,
            scope: "github:pr.read",
            name: exposedToolName(r.prefix, "pull_request_read"),
          }),
        )
      );
    }
    // A stream has no individual tool. Don't infer permission to use a restricted connection.
    return (
      r.payload.subscription === subscriptionStamp(r) &&
      keys.has(grantKey(r.connection, customScope(r.connection, "read"))) &&
      ![...keys].some((k) => k.startsWith(grantKey(r.connection, "deny:")))
    );
  });
}

const receiptStamp = (row: Receipt, q: Viewer) => digest(q.orgId, q.personId, q.agentId, row.payload.key);

function asSignal(row: Receipt, q: Viewer): RondaSignal {
  const { type, key, repo, number } = row.payload;
  const sourceRef = { kind: "connector" as const, id: row.id, stamp: receiptStamp(row, q) };
  const make = (topic: ProactiveTopic, rank: number, pt: string, en: string): RondaSignal => ({
    source: "connectors",
    key: `connectors.${String(key).slice(0, 32)}`,
    topic,
    text: en,
    urgent: false,
    notice: { rank, pt, en },
    sourceRef,
  });
  if (type === "hook" || type === "app") {
    const link = `https://github.com/${repo}/pull/${number}`;
    return make(
      "next",
      75,
      `Abriram o PR #${number} no GitHub. Quer que eu revise as mudanças? ${link}`,
      `PR #${number} was opened on GitHub. Would you like me to review the changes? ${link}`,
    );
  }
  const service = URL.canParse(row.serverUrl) ? (presetForServer(row.serverUrl)?.label ?? "MCP") : "MCP";
  if (type === "lead")
    return make(
      "opportunities",
      80,
      `${service} · Chegou um lead prioritário. Quer que eu prepare o primeiro contato?`,
      `${service} · A high-priority lead came in. Would you like me to draft an introduction?`,
    );
  if (type === "ticket")
    return make(
      "replies",
      85,
      `${service} · Chegou um chamado prioritário. Quer que eu prepare uma resposta?`,
      `${service} · A high-priority ticket came in. Would you like me to draft a reply?`,
    );
  return make(
    "replies",
    90,
    `${service} · Chegou uma mensagem de um cliente prioritário. Quer que eu prepare uma resposta?`,
    `${service} · A priority customer sent a message. Would you like me to draft a reply?`,
  );
}

export async function connectorSignals(
  db: Database,
  q: Viewer & { since: Date; now: Date; disabledTopics?: readonly ProactiveTopic[] },
): Promise<RondaSignal[]> {
  const unique = new Map<string, RondaSignal>();
  for (const row of await receipts(db, q, q)) {
    const signal = asSignal(row, q);
    if (!q.disabledTopics?.includes(signal.topic)) unique.set(signal.key, signal);
  }
  return [...unique.values()];
}

export async function connectorSignalValid(
  db: Executor,
  orgId: string,
  userId: string,
  agentId: string,
  ref: { id: string; stamp: string },
): Promise<boolean> {
  if (!UUID.test(ref.id)) return false;
  const q = { orgId, agentId, personId: userId };
  const [row] = await receipts(db, q, { id: ref.id });
  return !!row && receiptStamp(row, q) === ref.stamp;
}

/** Batched `connectorSignalValid`: loads receipts, eligible agents, grants and repos once per batch instead of N+1. */
export async function connectorSignalsValidBatch(
  db: Executor,
  orgId: string,
  userId: string,
  member: Membership,
  items: readonly { id: string; agentId: string; sourceRef: { id: string; stamp: string } }[],
): Promise<Set<string>> {
  const valid = new Set<string>();
  if (items.length === 0 || !can(member, "read") || !can(member, "post") || workRefusal(member.standing)) return valid;
  const candidates = items.filter((item) => UUID.test(item.sourceRef.id));
  if (candidates.length === 0) return valid;

  const agentIds = [...new Set(candidates.map((x) => x.agentId))];
  const agentRows = await db
    .select({ id: agents.id, ...ACCESS_COLUMNS, builtin: agents.builtin })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        inArray(agents.id, agentIds),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        isNull(agents.operatorHoldAt),
      ),
    );
  const speaker = speakerOf(member);
  const eligibleAgents = new Set(
    agentRows
      .filter((a) => canTalkTo(a, userId, speaker) && (isRightHand(a) || managesRoutinesOf(a, userId, member)))
      .map((a) => a.id),
  );
  if (eligibleAgents.size === 0) return valid;

  const activeItems = candidates.filter((x) => eligibleAgents.has(x.agentId));
  if (activeItems.length === 0) return valid;

  const receiptIds = [...new Set(activeItems.map((x) => x.sourceRef.id))];
  const eligibleAgentList = [...eligibleAgents];
  const rows = rowsOf<Receipt>(
    await db.execute(sql`
      select o.id, o.payload, c.id as connection, c.tool_prefix as prefix, c.server_url as "serverUrl",
        c.account_id as "accountId", c.composio_account_id as "composioAccountId", c.owner_user_id as "ownerUserId",
        s.method, s.filter, s.poll_tool as "pollTool", s.resource_uri as "resourceUri"
      from outbox o
      join connector_connections c on c.org_id=o.org_id and c.id::text=o.payload->>'connection'
        and c.revoked_at is null and c.status='active'
      left join mcp_event_subscriptions s on s.org_id=c.org_id and s.connection_id=c.id
        and s.id::text=o.payload->>'binding' and s.active
      where o.org_id=${orgId} and o.kind=${KIND} and o.status='done' and o.payload->>'person'=${digest(userId)}
        and o.id in (${sql.join(
          receiptIds.map((id) => sql`${id}::uuid`),
          sql`,`,
        )})
        and not exists (select 1 from organization_members m where m.org_id=o.org_id and m.user_id=${userId}
          and m.team_week->'declinedReviews' ? c.id::text)
        and (
          (c.connector='github' and c.owner_user_id is null and (
            (o.payload->>'type'='app' and exists (
              select 1 from github_app_installations i where i.org_id=c.org_id and i.id::text=o.payload->>'binding'
              and i.created_by_user_id=${userId} and i.suspended_at is null and i.updated_at<=o.created_at))
            or (o.payload->>'type'='hook' and c.created_by_user_id=${userId} and c.auth_type<>'github_app' and exists (
              select 1 from webhook_endpoints w where w.org_id=c.org_id and w.id::text=o.payload->>'binding'
              and w.provider='github' and w.created_by_user_id=${userId} and w.revoked_at is null
              and (w.secret_set_at is null or w.secret_set_at<=o.created_at)))
          ))
          or (c.connector like 'custom:%' and coalesce(c.owner_user_id,c.created_by_user_id)=${userId}
            and o.payload->>'type' in ('client','ticket','lead')
            and o.payload->>'agent' in (${sql.join(
              eligibleAgentList.map((id) => sql`${id}`),
              sql`,`,
            )})
            and exists (select 1 from routines r where r.org_id=c.org_id and r.id=s.routine_id and r.active
              and r.deleted_at is null and r.agent_id::text=o.payload->>'agent' and r.created_by_user_id=${userId}
              and r.trigger_type='event' and r.event='mcp.event')
            and (s.poll_tool is null or exists (select 1 from custom_tools t where t.org_id=c.org_id and t.connection_id=c.id
              and t.name=s.poll_tool and t.removed_at is null and t.access='read' and not t.sensitive and not coalesce(t.destructive_hint,false))))
        )`),
  );
  if (rows.length === 0) return valid;
  const byId = new Map(rows.map((r) => [r.id, r]));

  const matchedAgents = new Set<string>();
  const repoAgents = new Set<string>();
  for (const item of activeItems) {
    const r = byId.get(item.sourceRef.id);
    if (!r) continue;
    const { type, repo, key } = r.payload;
    if (typeof key !== "string" || r.payload.account !== accountStamp(r)) continue;
    if (type !== "app" && type !== "hook" && r.payload.agent !== item.agentId) continue;
    if (receiptStamp(r, { orgId, personId: userId, agentId: item.agentId }) !== item.sourceRef.stamp) continue;
    matchedAgents.add(item.agentId);
    if (repo) repoAgents.add(item.agentId);
  }
  if (matchedAgents.size === 0) return valid;

  const [keysEntries, reposEntries] = await Promise.all([
    Promise.all([...matchedAgents].map(async (id) => [id, await freshGrantedKeys(db, orgId, id)] as const)),
    Promise.all([...repoAgents].map(async (id) => [id, await agentRepositoryList(db, orgId, id)] as const)),
  ]);
  const keysByAgent = new Map(keysEntries);
  const reposByAgent = new Map(reposEntries);

  for (const item of activeItems) {
    const r = byId.get(item.sourceRef.id);
    if (!r) continue;
    const { type, repo, number, key } = r.payload;
    if (typeof key !== "string" || r.payload.account !== accountStamp(r)) continue;
    if (type !== "app" && type !== "hook" && r.payload.agent !== item.agentId) continue;
    if (receiptStamp(r, { orgId, personId: userId, agentId: item.agentId }) !== item.sourceRef.stamp) continue;
    const keys = keysByAgent.get(item.agentId);
    if (!keys) continue;
    if (type === "app" || type === "hook") {
      const parsed = typeof repo === "string" && parseRepo(repo);
      const repos = reposByAgent.get(item.agentId) ?? [];
      if (
        positive(number) &&
        parsed &&
        repoInList(repos, parsed.owner, parsed.repo) &&
        isAllowed(
          toolAccess(keys, {
            connectionId: r.connection,
            scope: "github:pr.read",
            name: exposedToolName(r.prefix, "pull_request_read"),
          }),
        )
      ) {
        valid.add(item.id);
      }
      continue;
    }
    if (
      r.payload.subscription === subscriptionStamp(r) &&
      keys.has(grantKey(r.connection, customScope(r.connection, "read"))) &&
      ![...keys].some((k) => k.startsWith(grantKey(r.connection, "deny:")))
    ) {
      valid.add(item.id);
    }
  }
  return valid;
}

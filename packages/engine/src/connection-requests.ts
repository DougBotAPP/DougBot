import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, inArray, isNotNull, isNull, schema, sql } from "@dougbot/db";
import {
  bundlesForAccess,
  GOOGLE_ACCESS,
  GOOGLE_BUNDLE_COVERS,
  GOOGLE_BUNDLE_ORDER,
  type GoogleBundleId,
  googleBundlesCover,
  offeredGoogleBundles,
} from "@dougbot/ui/google-bundles";
import { recordAudit } from "./audit";
import { connectionWaitId, queueConnectionCheck } from "./connection-check";
import {
  appsCatalog,
  catalogSummary,
  connectsViaComposio,
  describeApp,
  findApps,
  unavailableWhy,
} from "./connectors/apps-catalog";
import { CONNECTOR_CATALOG } from "./connectors/catalog";
import { grantedBundlesOf } from "./connectors/connections";
import type { ServerCatalog } from "./connectors/listing";
import { presetForServer } from "./connectors/presets";
import { cardPlace, NO_PERSON_READS } from "./consultations";
import { publishDelivery } from "./delivery";
import { firstNames } from "./device-resolve";
import { publishChannelEvent, publishMessageCreated } from "./events";
import { cutText } from "./format";
import { insertMessage, messageView } from "./messages";
import type { Notice } from "./notices";
import { adminsOf } from "./notification-producers";
import { notify, resolveNotifications } from "./notifications";
import { can, getMembership } from "./organizations";
import { enqueue } from "./outbox";
import { personBehindCall } from "./requester";
import { deliverNoticeToRun, resumeRunWithResult } from "./run-resume";
import { bodyCode } from "./run-tools";
import { CONNECT_APP_CARD, catalogConnector, hopOf } from "./setup-tools";
import { REQUEST_CONNECTION_TOOL } from "./tools/connector-first";
import { missingPermissions, privatePermissionId } from "./tools/permission";
import { ALL_TOOLS, grantKey, holdsConnectorScope, isPrivateConnectorScope } from "./tools/scopes";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { releaseHeldLine } from "./unmade-claims";

const { agentRuns, agentScopes, connectionRequests, connectorConnections, messages } = schema;

/**
 * Connect and continue (docs/adr/doug-0039-connect-and-continue.md): an agent whose task needs a service the workspace
 * hasn't connected (or that it lacks) calls `request_connection` instead of saying it has no access. A Connect card
 * goes in the conversation (the `connect_app` action card, which opens the app's own connect dialog, with
 * `params.request`), the run waits on it (`connection:<id>`, the usual pause), and once the agent holds a working
 * connection of that service (`settleConnectionRequests`, queued by whatever changes it: `queueConnectionCheck`) the
 * same run goes on, or, when it already ended, a notice starts one in the same conversation with the task. A person
 * who can't connect apps sees who can on the card, and those people are asked (`admin_ask`, reason `connector`).
 * Nobody within a day: the wait ends and the agent says so.
 */

export { REQUEST_CONNECTION_TOOL };

/** How long a run waits for a connection before it stops waiting and says so. */
export const CONNECTION_WAIT_MS = 24 * 3600_000;

/** The job that ends a request still open at its `expires_at`. */
export const CONNECTION_REQUEST_EXPIRED_JOB = "connection.request_expired";

export type ConnectionRequestState = "waiting" | "connected" | "expired";

/** `meta.actionCard.params.request` on the Connect card: what the apps read beside the card's own live check. */
export interface ConnectionRequestCard {
  id: string;
  agentId: string;
  runId: string;
  state: ConnectionRequestState;
  /** With `connected`: the agent went on with the task (its run, or a new one in the conversation). */
  resumed?: boolean;
  /** The people asked to connect it because whom the agent works for can't. */
  askedUserIds: string[];
  until: string;
  endedAt?: string;
}

export type ConnectionRequestRow = typeof connectionRequests.$inferSelect;

export interface ConnectionRequestDeps {
  db: Database;
  pubsub?: PubSub;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * How the agent stands with a service (a catalog connector or a one-click preset, by id): the workspace's working
 * connections of it, the one the agent reaches (a grant on it, or every tool of the workspace), the one it holds for
 * what the task needs, and whether one waits to be reconnected. Personal connections (ADR 0099 addendum) count only
 * when they are `forUserId`'s, the person the request is for, and only with a grant of the agent's own on them: "all
 * tools" never covers one, as `usableConnections` reads it, so a personal connection that a run couldn't use never
 * settles a request.
 *
 * `access` (a connector signed in by bundles: `calendar.read`, `gmail.read`…) is what the task needs of it: `held` is
 * then a connection where the agent holds every one of them (`holdsConnectorScope`), never just any grant on it, so an
 * agent given only Gmail doesn't hold the agenda (docs/adr/doug-0099-native-google-workspace.md, addendum
 * 2026-12-17). With none, `held` is `reached`.
 */
export async function serviceStanding(
  db: Executor,
  orgId: string,
  agentId: string,
  service: string,
  forUserId: string | null,
  access: readonly string[] = [],
): Promise<{ working: string[]; held: string | null; reached: string | null; reconnect: boolean }> {
  const rows = await db
    .select({
      id: connectorConnections.id,
      connector: connectorConnections.connector,
      serverUrl: connectorConnections.serverUrl,
      status: connectorConnections.status,
      ownerUserId: connectorConnections.ownerUserId,
    })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.orgId, orgId), isNull(connectorConnections.revokedAt)));
  const mine = rows.filter(
    (c) =>
      (!c.ownerUserId || c.ownerUserId === forUserId) &&
      (c.connector === service || (c.connector.startsWith("custom:") && presetForServer(c.serverUrl)?.id === service)),
  );
  const personal = new Set(mine.filter((c) => c.ownerUserId).map((c) => c.id));
  const working = mine.filter((c) => c.status !== "needs_reconnect").map((c) => c.id);
  const reconnect = mine.some((c) => c.status === "needs_reconnect");
  if (working.length === 0) return { working, held: null, reached: null, reconnect };
  // Read fresh, never through the scope cache: a grant made a moment ago in another process counts.
  const grants = await db
    .select({ connectionId: agentScopes.connectionId, scope: agentScopes.scope })
    .from(agentScopes)
    .where(and(eq(agentScopes.orgId, orgId), eq(agentScopes.agentId, agentId)));
  const every = grants.some((g) => g.connectionId === null && g.scope === ALL_TOOLS);
  const reached =
    working.find(
      (id) => (every && !personal.has(id)) || grants.some((g) => g.connectionId === id && !g.scope.startsWith("deny:")),
    ) ?? null;
  if (access.length === 0) return { working, held: reached, reached, reconnect };
  const keys = new Set(grants.map((g) => grantKey(g.connectionId, g.scope)));
  const connectorOf = new Map(mine.map((c) => [c.id, c.connector]));
  const held =
    working.find((id) =>
      access.every((a) => holdsConnectorScope(keys, { id, personal: personal.has(id) }, `${connectorOf.get(id)}:${a}`)),
    ) ?? null;
  return { working, held, reached, reconnect };
}

/** The request card's words for the run: the people asked, by first name. */
const namesOf = async (db: Executor, ids: string[]) => {
  const names = await firstNames(db, ids);
  return ids.map((id) => names.get(id) ?? "an admin");
};

const joinWords = (names: string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** `request_connection`, for every agent; a run nobody is behind (a routine) is refused by the run policy. */
export function createConnectionRequestToolSource(deps: { pubsub?: PubSub; catalog?: ServerCatalog }): ToolSource {
  const tool: ToolDefinition = {
    name: REQUEST_CONNECTION_TOOL,
    description:
      "When the task needs an app or service this workspace hasn't connected (Google Ads, HubSpot, Notion, Google Drive…), call this instead of saying you have no access or stopping. It posts a one-tap Connect card in this conversation (it opens the app's own connect dialog; whoever can't connect apps sees who can, and they are asked) and your run pauses. Once it's connected you go on by yourself, here, with what you said in `next`: the person never asks again. A day with nobody connecting it ends the wait. Also when Google (Gmail, Calendar, Drive) is connected but its sign-in doesn't allow what the task needs (reading mail on a sign-in that only reads the agenda, creating an event on a read-only one): pass `access`, and the card asks Google for that alone. Not for a key a command needs (request_secret), nor for an app that is connected but not given to you (request_permission).",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        service: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "The app or service by name or id (Google Ads, HubSpot, notion).",
        },
        why: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description:
            "One short line on the card for the person, in their language: what you need it for ('Para puxar os gastos da campanha de março.').",
        },
        next: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "What you'll do once it's connected, in your words: you read it again when you go on.",
        },
        access: {
          type: "array",
          items: { type: "string", enum: GOOGLE_ACCESS },
          maxItems: GOOGLE_ACCESS.length,
          description:
            "Google Workspace only: what the task needs of the sign-in, the least that does it (`calendar.read` to see the agenda, `calendar.write` to create or change events, `gmail.read` to read mail, `gmail.write` to draft or send, `drive.read`, `drive.write`). Left out: what the app's name says (Gmail reads mail, Google Calendar reads the agenda).",
        },
      },
      required: ["service", "why", "next"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Ask to connect ${str(input.service) || "an app"}` }),
    async execute(input, ctx) {
      try {
        return await requestConnection(deps, ctx, {
          service: str(input.service),
          why: cutText(str(input.why), 300),
          next: cutText(str(input.next), 500),
          access: Array.isArray(input.access) ? input.access.filter((a): a is string => typeof a === "string") : [],
        });
      } catch (error) {
        return { content: `Failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  };
  return { name: "connection-requests", tools: async () => [tool, appsCatalogTool(deps.catalog)] };
}

/** `apps_catalog`'s name: what the prompts point at for any question about which apps exist. */
export const APPS_CATALOG_TOOL = "apps_catalog";

/**
 * `apps_catalog` (docs/adr/doug-0072-connectors-via-dougbot.md, §5): every app DougBot connects, what each does, which
 * this workspace has and how to get one, read in code. A tool instead of the list in every prompt: about 100 apps
 * would cost every run thousands of tokens for a question few runs have; the prompts carry one line that points here.
 */
function appsCatalogTool(catalog: ServerCatalog | undefined): ToolDefinition {
  return {
    name: APPS_CATALOG_TOOL,
    description:
      "Every app DougBot connects (Instagram, Gmail, Google Drive, Slack, HubSpot…), what each can do, which this workspace has connected and how to get one. Check here before telling anyone an app is missing, off or unavailable. With `app`, that app in full.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", maxLength: 80, description: "An app by name or by what it does (Instagram, email)." },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: str(input.app) ? `Look up ${str(input.app)}` : "List the apps DougBot connects" }),
    async execute(input, ctx) {
      if (!catalog) return { content: "The app catalog isn't available here.", isError: true };
      const apps = await appsCatalog(ctx.db, ctx.orgId, catalog, await personBehindCall(ctx).catch(() => null));
      const name = str(input.app);
      if (!name) return { content: catalogSummary(apps) };
      const found = findApps(apps, name);
      if (found.length === 0) {
        return {
          content: `No app named "${name}" connects in one click. If it has an MCP server, ask the person for its https address and offer it with offer_connect_app; if it has a web version, use it in your browser with the person signing in.`,
        };
      }
      return { content: found.map(describeApp).join("\n\n") };
    },
  };
}

async function requestConnection(
  deps: { pubsub?: PubSub; catalog?: ServerCatalog },
  ctx: ToolContext,
  input: { service: string; why: string; next: string; access?: string[] },
): Promise<ToolOutput> {
  const forUserId = await personBehindCall(ctx);
  if (!forUserId) {
    return {
      content:
        "Only a person's own request can ask to connect an app (not a routine or another agent). Say in one line which app the work needs.",
      isError: true,
    };
  }
  if (!input.why || !input.next) return { content: "Give `why` and `next`: one short line each.", isError: true };
  const found = await googleWhenNative(ctx, input, catalogConnector(input.service, deps.catalog), deps.catalog);
  if (!found) {
    return {
      content: `"${input.service}" isn't an app this workspace connects in one click. If it has an MCP server, ask the person for its https address and offer it with offer_connect_app; if it has a web version, use it in your browser with the person signing in.`,
      isError: true,
    };
  }
  if (!found.available) {
    return {
      content: found.soon
        ? `${found.label} doesn't let DougBot connect in one click yet. If it gives an API key, ask the person for its MCP server's https address and offer it with offer_connect_app; else use its web version in your browser.`
        : unavailableWhy(found.label, connectsViaComposio(found.id, deps.catalog)),
      isError: true,
    };
  }
  const bundled = signsInByBundles(found.id);
  const offered = bundled ? offeredBundles(found.id, deps.catalog) : [];
  const access = bundled ? (input.access?.length ? input.access : accessByName(input.service)) : [];
  const bundles = bundled ? bundlesForAccess(access, offered) : [];
  if (!bundles) {
    return {
      content: `This server's ${found.label} doesn't offer ${access.join(", ")}. Tell the person in one line that it isn't available here.`,
      isError: true,
    };
  }
  const standing = await serviceStanding(ctx.db, ctx.orgId, ctx.agentId, found.id, forUserId, bundled ? access : []);
  // What the task needs of the connection and the agent doesn't hold: Gmail is private to each agent (no grant of the
  // whole connection covers it), and an agent given only Gmail doesn't hold the agenda. That comes first, and no
  // Connect card promises tools it won't have (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17).
  const target = standing.held ?? standing.reached ?? standing.working[0] ?? null;
  const lacking =
    !standing.held && target && bundled ? await accessLacking(ctx.db, ctx.orgId, ctx.agentId, target, access) : null;
  // The sign-in lacks it too (a sign-in that only reads the agenda, asked for mail): nothing of it can be turned on for
  // the agent before Google allows it, so the one way is the card that widens the sign-in, and the request then keeps
  // waiting for the agent's access (`settleConnectionRequests`), never a step the screens don't offer yet.
  const googleToo =
    lacking !== null && bundles.length > 0 && (await lacksBundles(ctx.db, target as string, bundles)) !== null;
  if (lacking && !googleToo) {
    const step = await grantStep(ctx.db, ctx.orgId, ctx.agentId, lacking);
    // A person's own sign-in: only they turn it on for the agent, on its page. The request is kept waiting (no card,
    // the run not paused: the agent tells them first), so the check that turning it on queues (`setAgentScopes`,
    // `grantScopes`) takes the task up again.
    if (lacking.connection.ownerUserId) {
      const kept = await keepWaitingForPrivate(deps, ctx, { found, forUserId, input, bundles, access });
      if (!kept) return { content: NO_PERSON_READS, isError: true };
      return { content: `${step}; ${PRIVATE_GOES_ON}` };
    }
    return { content: `${step}; once it's on, carry on.`, isError: true };
  }
  // Its sign-in may not give what the task needs (docs/adr/doug-0099-native-google-workspace.md, addendum
  // 2026-12-17): the card then asks Google for that alone, on the connection the agent holds or will be given.
  const widenFrom = standing.held ?? (lacking ? target : null);
  const widen = widenFrom && bundles.length > 0 ? await lacksBundles(ctx.db, widenFrom, bundles) : null;
  if (standing.held && !widen) {
    const allows = bundled ? await signInAllows(ctx.db, ctx.orgId, ctx.agentId, standing.held) : null;
    return {
      content: `${found.label} is connected and yours already: use its tools (${searchToolsFor(found.label)}) and carry on.${allows ? ` Its sign-in allows: ${allows}. If the task needs more, call request_connection again with \`access\`.` : ""}`,
    };
  }
  if (!widen && standing.working.length > 0) {
    return {
      content: `${found.label} is connected in this workspace but not given to you: ask for it with request_permission (permission "connector:${standing.working[0]}"). Its card asks whoever gives access, and you go on once they do.`,
      isError: true,
    };
  }
  // Asked again while it still waits (a person wrote meanwhile): the open request is waited on, no second card. A
  // need it didn't have (writing the agenda after reading mail) joins it and its card: it settles once all of it came.
  const [open] = await ctx.db
    .select()
    .from(connectionRequests)
    .where(
      and(
        eq(connectionRequests.orgId, ctx.orgId),
        eq(connectionRequests.runId, ctx.runId),
        eq(connectionRequests.service, found.id),
        eq(connectionRequests.state, "waiting"),
      ),
    )
    .limit(1);
  if (open) {
    const added = await joinOpenRequest({ db: ctx.db, pubsub: deps.pubsub }, open, bundles, access);
    return {
      content: added
        ? `Added ${access.join(", ")} to the request to connect ${found.label} that is still open: its card asks for all of it now, and you go on once all of it is allowed. Waiting for it.`
        : `This is the same request to connect ${found.label} that is still open: waiting for it.`,
      data: { pause: { kind: "connection", id: connectionWaitId(open.id) } },
    };
  }
  const at = await cardPlace(ctx);
  if (!at) return { content: NO_PERSON_READS, isError: true };
  const may =
    (widen?.ownerUserId != null && widen.ownerUserId === forUserId) ||
    can(await getMembership(ctx.db, forUserId, ctx.orgId), "manage_connectors");
  const asked = may
    ? []
    : (await adminsOf({ db: ctx.db }, ctx.orgId, "manage_connectors")).filter((id) => id !== forUserId);
  if (!may && asked.length === 0) {
    return {
      content: `Nobody in this workspace can connect apps, so ${found.label} can't be connected now. Tell the person in one line.`,
      isError: true,
    };
  }
  const id = Bun.randomUUIDv7();
  const now = new Date();
  const until = new Date(now.getTime() + CONNECTION_WAIT_MS);
  const request: ConnectionRequestCard = {
    id,
    agentId: ctx.agentId,
    runId: ctx.runId,
    state: "waiting",
    askedUserIds: asked,
    until: until.toISOString(),
  };
  await ctx.db.insert(connectionRequests).values({
    id,
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    channelId: at.channelId,
    threadId: at.threadId,
    requestedForUserId: forUserId,
    service: found.id,
    label: found.label,
    why: input.why,
    nextStep: input.next,
    askedUserIds: asked,
    bundles,
    access,
    expiresAt: until,
  });
  const message = await insertMessage(ctx.db, {
    orgId: ctx.orgId,
    ...at,
    author: { type: "agent", agentId: ctx.agentId, runId: ctx.runId, hop: await hopOf(ctx) },
    body: `Connect ${found.label}: ${input.why}`,
    meta: {
      ...bodyCode(CONNECT_APP_CARD, { name: found.label }),
      actionCard: {
        kind: "connect_app",
        forUserId,
        params: {
          connector: found.id,
          why: input.why,
          request,
          // What the sign-in is asked for, and the connection it widens (its people reconnect it with more).
          ...(bundles.length > 0 ? { bundles } : {}),
          ...(widen ? { connectionId: widen.id } : {}),
        },
      },
    },
  });
  await ctx.db
    .update(connectionRequests)
    .set({ messageId: message.id })
    .where(and(eq(connectionRequests.orgId, ctx.orgId), eq(connectionRequests.id, id)));
  if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(message)).catch(() => undefined);
  if (asked.length > 0) {
    await notify(
      { db: ctx.db, pubsub: deps.pubsub },
      {
        orgId: ctx.orgId,
        userIds: asked,
        kind: "admin_ask",
        groupKey: askGroup(id),
        waiting: true,
        actor: { type: "agent", id: ctx.agentId },
        source: {
          channelId: at.channelId,
          ...(at.threadId ? { threadId: at.threadId } : {}),
          messageId: message.id,
          agentId: ctx.agentId,
          userId: forUserId,
          runId: ctx.runId,
        },
        latest: { reason: "connector", title: found.label, text: input.why },
      },
    ).catch(() => undefined);
  }
  await recordAudit(ctx.db, {
    orgId: ctx.orgId,
    actor: { type: "agent", id: ctx.agentId },
    action: "connector.requested",
    target: { type: "agent", id: ctx.agentId },
    details: { requestId: id, service: found.id, requestedFor: forUserId, asked: asked.length },
  });
  await enqueue(ctx.db, {
    orgId: ctx.orgId,
    kind: CONNECTION_REQUEST_EXPIRED_JOB,
    payload: { requestId: id },
    dedupeKey: `${CONNECTION_REQUEST_EXPIRED_JOB}:${id}`,
    runAt: until,
  });
  // Connected between the check above and now (another tab): the job settles it at once.
  await queueConnectionCheck(ctx.db, ctx.orgId);
  const who = asked.length > 0 ? joinWords(await namesOf(ctx.db, asked.slice(0, 3))) : "";
  if (widen) {
    // Google allowing it isn't the agent having it yet (Gmail is private to each agent; a part of the connection it
    // wasn't given), and the agent is told only what will happen (`settleConnectionRequests`).
    const also = lacking?.missing.every((a) => isPrivateConnectorScope(`${lacking.connection.connector}:${a}`))
      ? "Mail is also private to each agent"
      : "It also has to be turned on for you";
    const then = !lacking
      ? "You wait here and go on by yourself once it's allowed."
      : lacking.connection.ownerUserId
        ? `${also}: once Google allows it you're told here, the person turns it on for you on your page, and you go on with the task by yourself once it's on.`
        : `${also}: once Google allows it you're told here how to ask for it.`;
    return {
      content: may
        ? `Posted the card to let ${found.label} do more (${access.join(", ")}): the person allows it from there. ${then}`
        : `Posted the card to let ${found.label} do more (${access.join(", ")}). The person who asked can't change the connection: ${who} ${asked.length === 1 ? "was" : "were"} asked to. ${then}`,
      data: { pause: { kind: "connection", id: connectionWaitId(id) }, actionCard: { messageId: message.id } },
    };
  }
  return {
    content: may
      ? `Posted the card to connect ${found.label}: the person connects it from there. You wait here and go on by yourself once it's connected.`
      : `Posted the card to connect ${found.label}. The person who asked can't connect apps: ${who} ${asked.length === 1 ? "was" : "were"} asked to. You wait here and go on by yourself once it's connected.`,
    data: { pause: { kind: "connection", id: connectionWaitId(id) }, actionCard: { messageId: message.id } },
  };
}

const askGroup = (requestId: string) => `admin-ask:connector:${requestId}`;

/** Google's apps that Composio also connects, which the server's own Google connector stands in for. */
const GOOGLE_APPS = new Set(["drive", "google-calendar", "gmail"]);

/**
 * The server's own Google connector in place of a Google app through Composio, when this server offers it and the
 * agent holds no connection of the Composio one: one sign-in that asks for the least (and the `access` the agent
 * names is Google's alone).
 */
async function googleWhenNative(
  ctx: ToolContext,
  input: { service: string; access?: string[] },
  found: ReturnType<typeof catalogConnector>,
  catalog: ServerCatalog | undefined,
) {
  const native = "google-workspace";
  if (!catalog?.oauthApps[native] || found?.id === native) return found;
  if (found ? !GOOGLE_APPS.has(found.id) : !input.access?.length) return found;
  if (found) {
    const forUserId = await personBehindCall(ctx).catch(() => null);
    const own = await serviceStanding(ctx.db, ctx.orgId, ctx.agentId, found.id, forUserId);
    if (own.held || own.working.length > 0) return found;
  }
  return catalogConnector(native, catalog) ?? found;
}

/** A connector whose sign-in asks for permission bundles (Google Workspace). */
const signsInByBundles = (id: string) => Boolean(CONNECTOR_CATALOG[id]?.oauth?.bundles);

/** The bundles this server offers of a connector signed in by bundles. */
function offeredBundles(id: string, catalog: ServerCatalog | undefined): GoogleBundleId[] {
  const app = catalog?.oauthApps[id] as { bundles?: readonly string[] } | undefined;
  return offeredGoogleBundles(
    app?.bundles?.length ? app.bundles : Object.keys(CONNECTOR_CATALOG[id]?.oauth?.bundles ?? {}),
  );
}

/** What a Google app's name asks for when the agent said nothing more: Gmail reads mail, Calendar the agenda. */
function accessByName(service: string): string[] {
  const s = service.toLowerCase();
  const out: string[] = [];
  if (/gmail|google mail|e-?mail/.test(s)) out.push("gmail.read");
  if (/calendar|agenda|calend/.test(s)) out.push("calendar.read");
  if (/drive/.test(s)) out.push("drive.read");
  return out;
}

/** The connection, when its sign-in lacks one of `bundles`; null when it gives them all. */
async function lacksBundles(db: Executor, connectionId: string, bundles: readonly string[]) {
  const [c] = await db.select().from(connectorConnections).where(eq(connectorConnections.id, connectionId));
  if (!c) return null;
  return googleBundlesCover(grantedBundlesOf(c) ?? [], bundles) ? null : c;
}

/**
 * What a bundle-signed connection lets this agent do, in its words: what the sign-in gives and the agent holds
 * (`holdsConnectorScope`: Gmail only when it is on for it, the rest with the connection or its scope). Null when it
 * isn't such a connection.
 */
async function signInAllows(db: Executor, orgId: string, agentId: string, connectionId: string) {
  const [c] = await db.select().from(connectorConnections).where(eq(connectorConnections.id, connectionId));
  const granted = c ? grantedBundlesOf(c) : undefined;
  if (!c || !granted) return null;
  const grants = await freshGrants(db, orgId, agentId);
  const access = GOOGLE_ACCESS.filter(
    (a) =>
      bundlesForAccess([a], granted) !== null &&
      holdsConnectorScope(grants, { id: c.id, personal: Boolean(c.ownerUserId) }, `${c.connector}:${a}`),
  );
  return access.length > 0 ? access.join(", ") : "nothing yet";
}

/**
 * How the agent gets the access it lacks on a connection, in its words (without the closing step): on a person's own
 * sign-in, they turn it on on its page; on the team's, `request_permission` with what it offers now (Gmail by itself,
 * the rest as the connection), else an admin on the agent's page. Never a permission it can't ask for.
 */
async function grantStep(db: Executor, orgId: string, agentId: string, lacking: Lacking) {
  const { connection: c, missing } = lacking;
  const mail = missing.every((a) => isPrivateConnectorScope(`${c.connector}:${a}`));
  const what = mail
    ? `Mail on ${c.label} is private to each agent and isn't on for you`
    : `${missing.join(", ")} on ${c.label} ${missing.length === 1 ? "isn't" : "aren't"} on for you`;
  if (c.ownerUserId)
    return `${what}. It's the person's own sign-in: only they turn it on for you, on your page in Tools and access (in Portuguese, Ferramentas e acesso), under ${c.label}. Tell them in one line`;
  const ids = [
    ...new Set(
      missing.map((a) =>
        isPrivateConnectorScope(`${c.connector}:${a}`) ? privatePermissionId(c.id, a) : `connector:${c.id}`,
      ),
    ),
  ];
  const offered = new Set((await missingPermissions({ db, orgId, agentId })).map((m) => m.id));
  if (ids.every((id) => offered.has(id)))
    return `${what}: ask for it with request_permission (${ids.map((id) => `permission "${id}"`).join(", then ")}). Its card asks whoever gives access`;
  return `${what}, and only an admin can turn it on, on your page in Tools and access (in Portuguese, Ferramentas e acesso), under ${c.label}. Say so in one line (the person asking may be that admin)`;
}

/** What happens once a person's own sign-in has Gmail turned on for the agent: what `settleConnectionRequests` does. */
const PRIVATE_GOES_ON =
  "once it's on (within a day), you're told here and go on with the task by yourself: don't wait for it in this reply.";

/**
 * The request kept waiting for the agent's private access on a person's own sign-in: this run's open one (its access
 * joined), else a new one with no card and nothing to pause on. Null when there is no conversation to go on in.
 */
async function keepWaitingForPrivate(
  deps: { pubsub?: PubSub },
  ctx: ToolContext,
  req: {
    found: { id: string; label: string };
    forUserId: string;
    input: { why: string; next: string };
    bundles: string[];
    access: string[];
  },
) {
  const [open] = await ctx.db
    .select()
    .from(connectionRequests)
    .where(
      and(
        eq(connectionRequests.orgId, ctx.orgId),
        eq(connectionRequests.runId, ctx.runId),
        eq(connectionRequests.service, req.found.id),
        eq(connectionRequests.state, "waiting"),
      ),
    )
    .limit(1);
  if (open) {
    await joinOpenRequest({ db: ctx.db, pubsub: deps.pubsub }, open, req.bundles, req.access);
    return open.id;
  }
  const at = await cardPlace(ctx);
  if (!at) return null;
  const id = Bun.randomUUIDv7();
  const until = new Date(Date.now() + CONNECTION_WAIT_MS);
  await ctx.db.insert(connectionRequests).values({
    id,
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    runId: ctx.runId,
    channelId: at.channelId,
    threadId: at.threadId,
    requestedForUserId: req.forUserId,
    service: req.found.id,
    label: req.found.label,
    why: req.input.why,
    nextStep: req.input.next,
    askedUserIds: [],
    bundles: req.bundles,
    access: req.access,
    expiresAt: until,
  });
  await enqueue(ctx.db, {
    orgId: ctx.orgId,
    kind: CONNECTION_REQUEST_EXPIRED_JOB,
    payload: { requestId: id },
    dedupeKey: `${CONNECTION_REQUEST_EXPIRED_JOB}:${id}`,
    runAt: until,
  });
  return id;
}

/** An agent's grants as keys, read fresh (never through the scope cache): a grant made a moment ago counts. */
async function freshGrants(db: Executor, orgId: string, agentId: string) {
  const rows = await db
    .select({ connectionId: agentScopes.connectionId, scope: agentScopes.scope })
    .from(agentScopes)
    .where(and(eq(agentScopes.orgId, orgId), eq(agentScopes.agentId, agentId)));
  return new Set(rows.map((g) => grantKey(g.connectionId, g.scope)));
}

type Lacking = { connection: typeof connectorConnections.$inferSelect; missing: string[] };

/**
 * The access scopes among `access` that the agent doesn't hold on a connection (`holdsConnectorScope`), with the
 * connection; null when it holds them all. A sign-in that gives them is not enough: Gmail is given to each agent by
 * itself (`isPrivateConnectorScope`), and the rest comes with the connection or its own scope.
 */
async function accessLacking(
  db: Executor,
  orgId: string,
  agentId: string,
  connectionId: string,
  access: readonly string[],
): Promise<Lacking | null> {
  if (access.length === 0) return null;
  const [c] = await db.select().from(connectorConnections).where(eq(connectorConnections.id, connectionId));
  if (!c) return null;
  const grants = await freshGrants(db, orgId, agentId);
  const missing = access.filter(
    (a) => !holdsConnectorScope(grants, { id: c.id, personal: Boolean(c.ownerUserId) }, `${c.connector}:${a}`),
  );
  return missing.length > 0 ? { connection: c, missing } : null;
}

/**
 * A second need of the same run joins its open request: the bundles and access it adds go on the row and on the
 * card (`params.bundles`), and the request settles only once all of them came. True when it added any.
 */
async function joinOpenRequest(
  deps: ConnectionRequestDeps,
  open: ConnectionRequestRow,
  bundles: readonly string[],
  access: readonly string[],
) {
  const moreBundles = bundles.filter((b) => !googleBundlesCover(open.bundles, [b]));
  const moreAccess = access.filter((a) => !open.access.includes(a));
  if (moreBundles.length === 0 && moreAccess.length === 0) return false;
  const joined = GOOGLE_BUNDLE_ORDER.filter((b) => open.bundles.includes(b) || moreBundles.includes(b));
  // The wider of two in one area asks for both (the whole calendar reads it too).
  const nextBundles = joined.filter((b) => !joined.some((w) => GOOGLE_BUNDLE_COVERS[w] === b));
  const [row] = await deps.db
    .update(connectionRequests)
    .set({ bundles: nextBundles, access: [...open.access, ...moreAccess] })
    .where(and(eq(connectionRequests.id, open.id), eq(connectionRequests.state, "waiting")))
    .returning();
  if (!row) return false;
  if (moreBundles.length > 0) await updateCardParams(deps, row, { bundles: nextBundles });
  return true;
}

/** The card's `request` with `patch` applied, and the apps told (`action_card.updated`). */
async function updateCard(
  deps: ConnectionRequestDeps,
  row: ConnectionRequestRow,
  patch: Partial<ConnectionRequestCard>,
) {
  await patchCard(
    deps,
    row,
    sql`jsonb_set(${messages.meta}, '{actionCard,params,request}', coalesce(${messages.meta}->'actionCard'->'params'->'request', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    true,
  );
}

/**
 * The card's `params` with `patch` applied (what it asks Google for, the connection it widens), and the apps told.
 * `unnamed`: only while the card names no connection yet.
 */
async function updateCardParams(
  deps: ConnectionRequestDeps,
  row: ConnectionRequestRow,
  patch: { bundles: string[] } | { connectionId: string },
  unnamed = false,
) {
  await patchCard(
    deps,
    row,
    sql`jsonb_set(${messages.meta}, '{actionCard,params}', coalesce(${messages.meta}->'actionCard'->'params', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    false,
    unnamed ? sql`${messages.meta}->'actionCard'->'params'->>'connectionId' is null` : undefined,
  );
}

/**
 * A waiting card that names no connection to widen (posted before the service was connected) names the connection the
 * request now follows, the team's or the asking person's own (`serviceStanding`), as `followReconnected` does after a
 * reconnect: the apps then open it as more of that sign-in, with what it has ticked, and the server keeps what it has
 * anyway (`startOAuth`), so answering the card never takes the agenda away (docs/adr/doug-0099-native-google-workspace.md,
 * addendum 2026-12-17).
 */
async function widenFromCard(deps: ConnectionRequestDeps, row: ConnectionRequestRow, connectionId: string) {
  if (row.messageId) await updateCardParams(deps, row, { connectionId }, true);
}

/**
 * The working connection a request's card is for (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17):
 * the one it names, else the one of its audience: the team's when the admins were asked (`askedUserIds`) or when the
 * person it works for manages connectors (an admin pressing a card connects the team's), else that person's own. Never a
 * sign-in of anyone else, which the people the card asks couldn't change, nor one the agent may never use.
 */
async function cardConnection(db: Executor, orgId: string, row: ConnectionRequestRow, working: readonly string[]) {
  if (working.length === 0) return null;
  const [card] = row.messageId
    ? await db
        .select({ named: sql<string | null>`${messages.meta}->'actionCard'->'params'->>'connectionId'` })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), eq(messages.id, row.messageId)))
    : [];
  if (card?.named) return working.includes(card.named) ? card.named : null;
  const team =
    row.askedUserIds.length > 0 ||
    !row.requestedForUserId ||
    can(await getMembership(db, row.requestedForUserId, orgId), "manage_connectors");
  const owner = team ? null : row.requestedForUserId;
  const rows = await db
    .select({ id: connectorConnections.id, ownerUserId: connectorConnections.ownerUserId })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.orgId, orgId), inArray(connectorConnections.id, [...working])));
  return working.find((id) => (rows.find((c) => c.id === id)?.ownerUserId ?? null) === owner) ?? null;
}

/**
 * The card's `meta` rewritten and the apps told; `decided`: the request ended, so a line held on it is let go. `only`:
 * a further condition on the card, which leaves it as it is when it doesn't hold.
 */
async function patchCard(
  deps: ConnectionRequestDeps,
  row: ConnectionRequestRow,
  meta: ReturnType<typeof sql>,
  decided = false,
  only?: ReturnType<typeof sql>,
) {
  if (!row.messageId) return;
  const [updated] = await deps.db
    .update(messages)
    .set({ meta })
    .where(
      and(
        eq(messages.orgId, row.orgId),
        eq(messages.id, row.messageId),
        sql`${messages.meta}->'actionCard'->>'kind' = 'connect_app'`,
        only,
      ),
    )
    .returning({ meta: messages.meta, threadId: messages.threadId });
  const card = updated?.meta?.actionCard as Record<string, unknown> | undefined;
  if (!card) return;
  await publishChannelEvent(deps.pubsub, {
    type: "action_card.updated",
    channelId: row.channelId,
    threadId: updated?.threadId ?? null,
    messageId: row.messageId,
    card,
  });
  if (decided) await releaseHeldLine(deps, row.orgId, row.messageId);
}

/** The request's state moves on once: the row as it is now, or null when it had already moved on. */
async function claim(db: Executor, id: string, state: ConnectionRequestState, connectionId: string | null = null) {
  const [row] = await db
    .update(connectionRequests)
    .set({ state, endedAt: new Date(), ...(connectionId ? { connectionId } : {}) })
    .where(and(eq(connectionRequests.id, id), eq(connectionRequests.state, "waiting")))
    .returning();
  return row ?? null;
}

/** What the agent goes on with: the request it was working on, read from its run's trigger. */
async function askedFor(db: Executor, row: ConnectionRequestRow) {
  const [run] = await db
    .select({ triggerMessageId: agentRuns.triggerMessageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, row.orgId), eq(agentRuns.id, row.runId)));
  if (!run?.triggerMessageId) return "";
  const [m] = await db
    .select({ body: messages.body })
    .from(messages)
    .where(and(eq(messages.orgId, row.orgId), eq(messages.id, run.triggerMessageId)));
  return m?.body ? cutText(m.body, 600) : "";
}

/** How to reach the tools of an app just connected: a CLI session has `tool_search`, every other run `find_tools`. */
const searchToolsFor = (label: string) =>
  `when they aren't listed, find them with tool_search "${label}", or find_tools when that is the one you have`;

/**
 * The agent goes on once the service is connected: the run still waiting on it reads the result and resumes; a run
 * that stopped waiting (a person wrote meanwhile) or ended gets a notice in its conversation, which joins its next run
 * or starts one, with the task. A canceled run stays stopped. True when the agent goes on.
 */
async function goOn(deps: ConnectionRequestDeps, row: ConnectionRequestRow, grant?: string): Promise<boolean> {
  const label = row.label;
  const task = await askedFor(deps.db, row);
  const from = `Your request to connect ${label}`;
  // Connected, but what the task needs of it is private to each agent (Gmail) and not on for this one, on a team
  // connection: its tools aren't there yet, so the agent asks for them (request_permission, which takes the task up
  // again once given) and goes on once they are.
  const said = grant
    ? `${label} is connected now. ${grant}; you go on with the task once it's on`
    : `${label} is connected now and its tools are yours`;
  const later = `${said}${grant ? "" : ` (${searchToolsFor(label)})`}. You were waiting on it to: ${row.nextStep}${task ? `\nWhat you were asked: «${task}»` : ""}\nCarry on with it now, without asking the person again.`;
  const resumed = await resumeRunWithResult(deps.db, {
    runId: row.runId,
    waitId: connectionWaitId(row.id),
    result: {
      content: grant
        ? `${said}: ${row.nextStep}`
        : `${said} from your next step (${searchToolsFor(label)}). Carry on with the task: ${row.nextStep}`,
    },
    late: { kind: "wait_result", from, text: later },
    pubsub: deps.pubsub,
  });
  if (resumed) return true;
  const [run] = await deps.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, row.orgId), eq(agentRuns.id, row.runId)));
  if (!run || run.status === "canceled") return false;
  const notice: Notice = { kind: "wait_result", from, text: later, refs: { waitId: connectionWaitId(row.id) } };
  const delivered = await deps.db.transaction((tx) => deliverNoticeToRun(tx, run, notice));
  await publishDelivery(deps.pubsub, delivered).catch(() => undefined);
  return true;
}

/**
 * Settles the workspace's open requests: each one whose agent now holds a working connection of its service is
 * `connected`, its card says so (and whether the agent goes on), its asks are done, and the agent goes on (`goOn`).
 * Returns the requests settled.
 */
export async function settleConnectionRequests(deps: ConnectionRequestDeps, orgId: string): Promise<string[]> {
  const open = await deps.db
    .select()
    .from(connectionRequests)
    .where(and(eq(connectionRequests.orgId, orgId), eq(connectionRequests.state, "waiting")))
    .limit(200);
  await followReconnected(deps, orgId, open);
  const settled: string[] = [];
  for (const r of open) {
    const standing = await serviceStanding(deps.db, orgId, r.agentId, r.service, r.requestedForUserId, r.access);
    // The sign-in the card is for: the team's when the admins were asked, the asking person's own when it was theirs.
    const onCard = r.access.length > 0 ? await cardConnection(deps.db, orgId, r, standing.working) : null;
    // A request that names what it needs (Google) follows the connection even before the agent reaches it: it is
    // told then how to get it.
    const target =
      standing.held ?? standing.reached ?? (r.access.length > 0 ? (onCard ?? standing.working[0]) : null) ?? null;
    if (!target) continue;
    // A request for more of a sign-in waits until the sign-in gives it. What of it the agent doesn't hold (Gmail,
    // private to each agent; the agenda, for an agent given only Gmail), the agent is told to ask for, never that its
    // tools are there (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17).
    if (r.bundles.length > 0 && (await lacksBundles(deps.db, target, r.bundles))) {
      // A card posted before there was a connection to widen gets the one of its own audience there is now, so the apps
      // open it as more of that sign-in, never as a sign-in of the card's bundles alone in its place, and never as
      // someone else's sign-in the people it asks can't change.
      if (onCard && (await lacksBundles(deps.db, onCard, r.bundles))) await widenFromCard(deps, r, onCard);
      continue;
    }
    const lacking = standing.held ? null : await accessLacking(deps.db, orgId, r.agentId, target, r.access);
    if (!standing.held && !lacking) continue;
    if (lacking?.connection.ownerUserId) {
      // The person's own sign-in: only they turn it on for the agent. The request keeps waiting, so turning it on
      // (`setAgentScopes`, `grantScopes`, which queue this check) settles it and the task goes on; the run still
      // waiting on the card reads, once, what to tell them.
      await resumeRunWithResult(deps.db, {
        runId: r.runId,
        waitId: connectionWaitId(r.id),
        result: {
          content: `${r.label} is connected now. ${await grantStep(deps.db, orgId, r.agentId, lacking)}; ${PRIVATE_GOES_ON}`,
        },
        waitingOnly: true,
      });
      continue;
    }
    const row = await claim(deps.db, r.id, "connected", target);
    if (!row) continue;
    const step = lacking ? await grantStep(deps.db, orgId, r.agentId, lacking) : undefined;
    const resumed = await goOn(deps, row, step).catch(() => false);
    await updateCard(deps, row, {
      state: "connected",
      resumed,
      endedAt: (row.endedAt ?? new Date()).toISOString(),
    });
    await resolveNotifications(deps, orgId, { groupKey: askGroup(row.id) }).catch(() => 0);
    settled.push(row.id);
  }
  return settled;
}

/**
 * Reconnecting makes a new connection and revokes the old one (`storeConnection`, one per owner and connector), so a
 * waiting card that widens a sign-in (`params.connectionId`) would name a connection nobody can sign in again: it
 * follows the one now in its place (the same owner's, of the same connector), and the apps are told. Whether that one
 * already gives what the card asks is the settle that follows (docs/adr/doug-0099-native-google-workspace.md, addendum
 * 2026-12-17).
 */
async function followReconnected(deps: ConnectionRequestDeps, orgId: string, open: ConnectionRequestRow[]) {
  const ids = open.filter((r) => r.messageId && r.bundles.length > 0).map((r) => r.messageId as string);
  if (ids.length === 0) return;
  const cards = await deps.db
    .select({ id: messages.id, widens: sql<string | null>`${messages.meta}->'actionCard'->'params'->>'connectionId'` })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        inArray(messages.id, ids),
        sql`${messages.meta}->'actionCard'->>'kind' = 'connect_app'`,
      ),
    );
  const named = [...new Set(cards.map((c) => c.widens).filter((id): id is string => Boolean(id)))];
  if (named.length === 0) return;
  const gone = await deps.db
    .select({
      id: connectorConnections.id,
      connector: connectorConnections.connector,
      ownerUserId: connectorConnections.ownerUserId,
    })
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.orgId, orgId),
        inArray(connectorConnections.id, named),
        isNotNull(connectorConnections.revokedAt),
      ),
    );
  if (gone.length === 0) return;
  const live = await deps.db
    .select({
      id: connectorConnections.id,
      connector: connectorConnections.connector,
      ownerUserId: connectorConnections.ownerUserId,
    })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.orgId, orgId), isNull(connectorConnections.revokedAt)));
  const inPlaceOf = new Map<string, string>();
  for (const old of gone) {
    const now = live.find((c) => c.connector === old.connector && c.ownerUserId === old.ownerUserId);
    if (now) inPlaceOf.set(old.id, now.id);
  }
  for (const card of cards) {
    const next = card.widens ? inPlaceOf.get(card.widens) : undefined;
    const row = next ? open.find((r) => r.messageId === card.id) : undefined;
    if (next && row) await updateCardParams(deps, row, { connectionId: next });
  }
}

/**
 * A day went by: a request still open (checked once more first) ends, its card says so, and a run still waiting on it
 * reads that it stopped waiting. False: it had already ended.
 */
export async function expireConnectionRequest(deps: ConnectionRequestDeps, requestId: string): Promise<boolean> {
  const [r] = await deps.db.select().from(connectionRequests).where(eq(connectionRequests.id, requestId));
  if (r?.state !== "waiting") return false;
  if ((await settleConnectionRequests(deps, r.orgId)).includes(requestId)) return false;
  const row = await claim(deps.db, requestId, "expired");
  if (!row) return false;
  await resumeRunWithResult(deps.db, {
    runId: row.runId,
    waitId: connectionWaitId(row.id),
    result: {
      content: `Nobody connected ${row.label} within a day, so you stopped waiting. Tell the person in one line that once it's connected they can ask you again.`,
    },
    waitingOnly: true,
  });
  await updateCard(deps, row, { state: "expired", endedAt: (row.endedAt ?? new Date()).toISOString() });
  await resolveNotifications(deps, row.orgId, { groupKey: askGroup(row.id) }).catch(() => 0);
  return true;
}

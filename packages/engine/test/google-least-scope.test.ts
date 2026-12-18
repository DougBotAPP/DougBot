import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createFakeMailConnector, type MailAdapters } from "@dougbot/adapters";
import { and, EXTRA_COLUMNS, eq, isNull, schema, sql } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  bundlesForAccess,
  GOOGLE_SCOPES,
  googleBundleLocked,
  googleBundlesCover,
  googlePicksExactly,
  grantedGoogleBundles,
  initialGoogleBundles,
  offeredGoogleBundles,
  toggleGoogleBundle,
} from "@dougbot/ui/google-bundles";
import {
  type ConnectorDeps,
  carryOver,
  checkAgentDraft,
  completeComposioConnect,
  completeOAuth,
  connectionView,
  createConnectionRequestToolSource,
  createImapAccount,
  createNativeConnectorToolSource,
  createOrganization,
  createPermissionToolSource,
  createRoutine,
  createScheduleToolSource,
  createToolGateway,
  deleteAccount,
  drainOutbox,
  getAgentAccess,
  getMeetingCalendarConnections,
  grantScopes,
  listAgentScopes,
  listMailAccounts,
  type MailDeps,
  mailAccountView,
  migrateComposioGmailToGoogle,
  missingPermissions,
  moveConnectionToTeam,
  type OAuthApps,
  pollGoogleMailboxByAddress,
  postPersonMessage,
  removeMember,
  scheduleMeeting,
  setAgentMail,
  setAgentScopes,
  startComposioConnect,
  startGoogleMailConnect,
  startOAuth,
  type ToolContext,
  updateMailAccount,
} from "../src";
import type { McpConnect } from "../src/connectors/mcp";
import { AGENT_GOAL, addMember, type Fixture, setup } from "./fixtures";
import { giveMail, gmailAccount, imapAccount, type MailFixture, mailSetup, runContext } from "./mail-fixtures";

// The Google connection asks for the least it needs (docs/adr/doug-0099-native-google-workspace.md, addendum
// 2026-12-17): the agenda read-only by default, reading alone where only reading is done, and more through Google's
// incremental consent when a task needs it, from the agent's Connect card in the chat.

let f: Fixture;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const OAUTH_APPS: OAuthApps = {
  "google-workspace": {
    clientId: "goog-client-id",
    clientSecret: "goog-client-secret",
    bundles: offeredGoogleBundles(["calendar", "drive", "gmail"]),
  },
};
const IDENTITY =
  "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile";

/** Google's token endpoint answers with what the sign-in now holds (`granted`), as `include_granted_scopes` does. */
function googleMock() {
  const state = { granted: `${IDENTITY} ${GOOGLE_SCOPES.calendarRead}` };
  const http = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({
        access_token: "ya29.token",
        refresh_token: "1//refresh",
        expires_in: 3600,
        scope: state.granted,
      });
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      return Response.json({ id: "google-sub-1", email: "ana@acme.com", name: "Ana" });
    }
    return new Response(`Unhandled ${url}`, { status: 404 });
  }) as unknown as typeof fetch;
  return { http, state };
}

const depsOf = (fx: Fixture, http: typeof fetch): ConnectorDeps => ({
  db: fx.db,
  keyWrappers: [fx.keyWrapper],
  publicUrl: "https://chat.example.com",
  oauthApps: OAUTH_APPS,
  http,
});

const GMAIL_READ = "google-workspace:gmail.read";

/** The agent's Google tools a run is offered now. */
async function googleTools(fx: Fixture, http: typeof fetch, ctx: ToolContext) {
  const gateway = createToolGateway({
    sources: [createNativeConnectorToolSource({ ...depsOf(fx, http), artifacts: fx.artifactDeps })],
  });
  return (await gateway.list(ctx)).map((t) => t.name).filter((n) => n.startsWith("google_"));
}

/** The workspace's Google connection in force now (reconnecting replaces it). */
async function liveGoogle(fx: Fixture) {
  const [c] = await fx.db
    .select()
    .from(schema.connectorConnections)
    .where(
      and(
        eq(schema.connectorConnections.orgId, fx.org.id),
        eq(schema.connectorConnections.connector, "google-workspace"),
        isNull(schema.connectorConnections.revokedAt),
      ),
    );
  if (!c) throw new Error("no live Google connection");
  return c;
}

/** `request_connection` as the agent calls it, in a run of the owner's request. */
async function requestTool(fx: Fixture) {
  const ctx = await runContext(fx);
  const src = createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } as never });
  const tool = (await src.tools(ctx)).find((t) => t.name === "request_connection");
  if (!tool) throw new Error("no request_connection");
  return { ctx, call: (input: Record<string, unknown>) => tool.execute(input, ctx) };
}

const askedScopes = (authorizeUrl: string) => (new URL(authorizeUrl).searchParams.get("scope") ?? "").split(" ");

/**
 * Signs Google in as the apps do. `exact`: the connection's own Reconectar, which may untick a bundle; anything else
 * (a card, the gallery, the notices) only widens what the same owner's sign-in has.
 */
async function signIn(fx: Fixture, http: typeof fetch, bundles?: string[], personal = false, exact = false) {
  const deps = depsOf(fx, http);
  const started = await startOAuth(deps, fx.owner.id, fx.org.id, "google-workspace", {
    returnTo: "/settings/connectors",
    ...(bundles ? { bundles } : {}),
    ...(personal ? { personal: true } : {}),
    ...(exact ? { exact: true } : {}),
  });
  const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
  const done = await completeOAuth(deps, { id: fx.owner.id }, { state, code: "code" });
  return { started, connection: done.connection };
}

describe("the bundles, as the server and the apps read them", () => {
  test("an operator's whole area brings reading it alone; Drive stays one or the other", () => {
    expect(offeredGoogleBundles(["calendar", "drive", "gmail"])).toEqual([
      "calendar_read",
      "calendar",
      "drive",
      "gmail_read",
      "gmail",
    ]);
    expect(offeredGoogleBundles(["calendar", "drive_file"])).toEqual(["calendar_read", "calendar", "drive_file"]);
    expect(offeredGoogleBundles(["gmail"])).toEqual(["gmail_read", "gmail"]);
  });

  test("a wider bundle covers the narrower; each task asks for the narrowest the server offers", () => {
    const full = [
      GOOGLE_SCOPES.calendar,
      GOOGLE_SCOPES.gmailModify,
      GOOGLE_SCOPES.gmailCompose,
      GOOGLE_SCOPES.gmailSend,
    ];
    expect(grantedGoogleBundles(full)).toEqual(["calendar_read", "calendar", "gmail_read", "gmail"]);
    expect(googleBundlesCover(["gmail"], ["gmail_read"])).toBe(true);
    expect(googleBundlesCover(["calendar_read"], ["calendar"])).toBe(false);
    const offered = offeredGoogleBundles(["calendar", "drive", "gmail"]);
    expect(bundlesForAccess(["gmail.read", "calendar.read"], offered)).toEqual(["calendar_read", "gmail_read"]);
    expect(bundlesForAccess(["calendar.write"], offered)).toEqual(["calendar"]);
    expect(bundlesForAccess(["gmail.read"], ["calendar_read", "calendar"])).toBeNull();
  });

  test("the picker opens with what the sign-in has and the card asks for, else the agenda read-only", () => {
    const offered = offeredGoogleBundles(["calendar", "drive", "gmail"]);
    expect(initialGoogleBundles({ offered })).toEqual(["calendar_read"]);
    expect(initialGoogleBundles({ offered, granted: ["calendar_read"], asked: ["gmail_read"] })).toEqual([
      "calendar_read",
      "gmail_read",
    ]);
    expect(initialGoogleBundles({ offered, granted: ["gmail_read", "gmail"], asked: ["gmail_read"] })).toEqual([
      "gmail",
    ]);
    expect(toggleGoogleBundle(["calendar_read"], "calendar", true, offered)).toEqual(["calendar"]);
    expect(toggleGoogleBundle(["calendar", "gmail_read"], "gmail_read", false, offered)).toEqual(["calendar"]);
  });
});

describe("signing in asks for the least", () => {
  test("nothing picked: the agenda read-only, never Gmail or the whole calendar", async () => {
    f = await setup();
    const { http } = googleMock();
    const { started, connection } = await signIn(f, http);
    const scopes = askedScopes(started.authorizeUrl);
    expect(scopes).toContain(GOOGLE_SCOPES.calendarRead);
    expect(scopes).not.toContain(GOOGLE_SCOPES.calendar);
    expect(scopes.some((s) => s.includes("gmail"))).toBe(false);
    expect(scopes.some((s) => s.includes("drive"))).toBe(false);
    expect(new URL(started.authorizeUrl).searchParams.get("include_granted_scopes")).toBe("true");
    // A sign-in that asked for the least is no gap to nag about.
    expect(connectionView(connection, OAUTH_APPS)).toMatchObject({
      reconnectAdds: [],
      grantedBundles: ["calendar_read"],
    });
  });

  test("reading mail asks gmail.readonly alone", async () => {
    f = await setup();
    const { http } = googleMock();
    const { started } = await signIn(f, http, ["gmail_read"]);
    const scopes = askedScopes(started.authorizeUrl);
    expect(scopes).toContain(GOOGLE_SCOPES.gmailRead);
    expect(scopes).not.toContain(GOOGLE_SCOPES.gmailModify);
    expect(scopes).not.toContain(GOOGLE_SCOPES.gmailSend);
  });
});

describe("tools follow what the sign-in allows", () => {
  test("a read-only agenda offers reading it, never writing it, nor Gmail or Drive", async () => {
    f = await setup();
    const { http } = googleMock();
    const { connection } = await signIn(f, http);
    const deps = depsOf(f, http);
    const gateway = createToolGateway({
      sources: [createNativeConnectorToolSource({ ...deps, artifacts: f.artifactDeps })],
    });
    const offered = (await gateway.list(await runContext(f))).map((t) => t.name);
    expect(offered).toContain("google_calendar_list_events");
    expect(offered).toContain("google_calendar_freebusy");
    expect(offered).not.toContain("google_calendar_create_event");
    expect(offered.some((n) => n.startsWith("google_drive_") || n.startsWith("google_gmail_"))).toBe(false);
    // The agent's access lists only what the sign-in allows.
    const access = await getAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id);
    const scopes = access.connectors.find((c) => c.connectionId === connection.id)?.scopes.map((s) => s.scope) ?? [];
    expect(scopes).toEqual(["google-workspace:calendar.read"]);
  });

  test("a sign-in that granted everything before keeps every tool, without reconnecting", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendar} ${GOOGLE_SCOPES.drive} ${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;
    const { connection } = await signIn(f, http, ["calendar", "drive", "gmail"]);
    const deps = depsOf(f, http);
    const gateway = createToolGateway({
      sources: [createNativeConnectorToolSource({ ...deps, artifacts: f.artifactDeps })],
    });
    const offered = (await gateway.list(await runContext(f))).map((t) => t.name);
    expect(offered).toContain("google_calendar_list_events");
    expect(offered).toContain("google_calendar_create_event");
    expect(offered).toContain("google_drive_search");
    expect(connectionView(connection, OAUTH_APPS).reconnectAdds).toEqual([]);
    // A sign-in whose scopes were never recorded asked for everything: every bundle.
    await f.db
      .update(schema.connectorConnections)
      .set({ oauthScopes: null })
      .where(eq(schema.connectorConnections.id, connection.id));
    const [unknown] = await f.db
      .select()
      .from(schema.connectorConnections)
      .where(eq(schema.connectorConnections.id, connection.id));
    expect(connectionView(unknown!, OAUTH_APPS).grantedBundles).toEqual([
      "calendar_read",
      "calendar",
      "drive_file",
      "drive",
      "gmail_read",
      "gmail",
    ]);
  });
});

/** @dev reads the agenda, then asks for Gmail; reading that it may, it finishes. */
const reply = (req: ModelRequest) => {
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("is connected now")) return { chunks: ["Read the client's last email."] };
  if (last.includes("tool_result")) return { chunks: ["ok"] };
  if (last.includes("email"))
    return {
      chunks: [],
      toolUses: [
        {
          name: "request_connection",
          input: {
            service: "Gmail",
            access: ["gmail.read"],
            why: "Para ler o último email do cliente.",
            next: "read the client's last email",
          },
        },
      ],
    };
  if (last.includes("agenda"))
    return {
      chunks: [],
      toolUses: [
        {
          name: "request_connection",
          input: { service: "Google Calendar", why: "Para ver a agenda.", next: "list today's events" },
        },
      ],
    };
  return { chunks: ["ok"] };
};

describe("a task that needs more asks for it in the chat", () => {
  test("the Connect card asks Google for Gmail alone, and the same task goes on once it's allowed", async () => {
    const { http, state } = googleMock();
    f = await setup({
      reply: reply as never,
      toolSources: [createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } })],
    });
    const { connection } = await signIn(f, http);
    // Mail is private to each agent: an admin gave this one Gmail's reading (as `request_permission` does).
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    await drainOutbox(f.db, f.handlers);

    // What the sign-in already gives needs no card: the agent reads what it allows.
    const agenda = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev what's on my agenda?",
    });
    await drainOutbox(f.db, f.handlers);
    const [agendaRun] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, agenda.id));
    expect(agendaRun?.status).toBe("done");
    const said = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, agendaRun!.id), eq(schema.agentRunSteps.kind, "tool_result")));
    expect(JSON.stringify(said.map((s) => s.data))).toContain("Its sign-in allows: calendar.read");

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read the client's last email",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    expect(run?.status).toBe("waiting_input");
    const cards = (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id))).filter(
      (m) => (m.meta.actionCard as { kind?: string } | undefined)?.kind === "connect_app",
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.meta.actionCard).toMatchObject({
      kind: "connect_app",
      params: { connector: "google-workspace", bundles: ["gmail_read"], connectionId: connection.id },
    });
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request?.bundles).toEqual(["gmail_read"]);

    // Signing in again for the agenda alone settles nothing: the task needs mail.
    await signIn(f, http, ["calendar_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("waiting");

    // The card's picker opens with what the sign-in has and the card asks for (`initialGoogleBundles`), and Google adds
    // Gmail to it: the same run goes on.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const picked = initialGoogleBundles({
      offered: OAUTH_APPS["google-workspace"]!.bundles!,
      granted: ["calendar_read"],
      asked: ["gmail_read"],
    });
    expect(picked).toEqual(["calendar_read", "gmail_read"]);
    const widened = await signIn(f, http, picked);
    expect(askedScopes(widened.started.authorizeUrl)).not.toContain(GOOGLE_SCOPES.gmailModify);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
    expect(after?.status).toBe("done");
    expect(connectionView(widened.connection, OAUTH_APPS).grantedBundles).toEqual(["calendar_read", "gmail_read"]);
  });
});

describe("Gmail is each agent's own, whatever the sign-in reads", () => {
  test("a sign-in that reads mail gives the agent no Gmail: it is told to ask for it, and has the tools once given", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["calendar_read", "gmail_read"]);
    const { ctx, call } = await requestTool(f);
    expect((await googleTools(f, http, ctx)).some((n) => n.startsWith("google_gmail_"))).toBe(false);

    const asked = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });
    expect(asked.isError).toBe(true);
    expect(asked.content).not.toContain("use its tools");
    expect(asked.content).toContain(`request_permission (permission "connector:${connection.id}:gmail.read")`);
    expect(asked.content).toContain("once it's on, carry on");
    expect(await f.db.select().from(schema.connectionRequests)).toHaveLength(0);

    // `request_permission` offers it, and approving it gives the agent Gmail's reading tools.
    const missing = await missingPermissions(ctx);
    expect(missing.find((m) => m.id === `connector:${connection.id}:gmail.read`)).toMatchObject({ scope: GMAIL_READ });
    const permission = (await createPermissionToolSource().tools(ctx))[0];
    const granted = await permission!.execute({ permission: `connector:${connection.id}:gmail.read` }, ctx);
    expect(granted.content).toContain("Turned on");
    const tools = await googleTools(f, http, ctx);
    expect(tools).toContain("google_gmail_search");
    expect(tools).not.toContain("google_gmail_send");

    const again = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });
    expect(again.isError).toBeFalsy();
    expect(again.content).toContain("Its sign-in allows: calendar.read, gmail.read");
  });

  test("neither the sign-in nor the agent reads mail: one card widens the sign-in, then the agent asks for Gmail", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection } = await signIn(f, http); // the agenda alone
    const { ctx, call } = await requestTool(f);

    // Gmail can't be given to the agent before Google allows it: the card that widens the sign-in comes first, and
    // the agent is told only what happens then.
    const first = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler" });
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain("Posted the card to let Google Workspace do more (gmail.read)");
    expect(first.content).toContain("you're told here how to ask for it");
    const [waiting] = await f.db.select().from(schema.connectionRequests);
    expect(waiting).toMatchObject({ state: "waiting", bundles: ["gmail_read"], access: ["gmail.read"] });
    const [posted] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, waiting?.messageId ?? ""));
    expect(posted?.meta.actionCard).toMatchObject({ params: { connectionId: connection.id, bundles: ["gmail_read"] } });

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["calendar_read", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    expect((await googleTools(f, http, ctx)).some((n) => n.startsWith("google_gmail_"))).toBe(false);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: (await liveGoogle(f)).id, scope: GMAIL_READ }]);
    expect(await googleTools(f, http, ctx)).toContain("google_gmail_search");
  });

  test("the card that widens Gmail settles only once the agent has its tools", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection } = await signIn(f, http); // the agenda alone
    const { ctx, call } = await requestTool(f);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const card = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler" });
    expect(JSON.stringify(card.data)).toContain("connection");
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["calendar_read", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    expect(await googleTools(f, http, ctx)).toContain("google_gmail_search");
  });

  test("Google connected for a task that reads mail: the run goes on to ask for Gmail, never told its tools are there", async () => {
    const { http, state } = googleMock();
    f = await setup({
      reply: reply as never,
      toolSources: [createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } })],
    });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read the client's last email",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    expect(run?.status).toBe("waiting_input");
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    // What the run read back on its waiting call (its transcript) and the steps it took after.
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
    const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, run!.id));
    const said = JSON.stringify([after, steps.map((r) => r.data)]);
    expect(said).toContain(`connector:${connection.id}:gmail.read`);
    expect(said).not.toContain("its tools are yours");
  });
});

/** @dev asks for Gmail, tells the person what to do with what it reads back, and reads the mail once it may. */
const personalReply = (req: ModelRequest) => {
  const last = JSON.stringify(req.messages.at(-1)?.content);
  if (last.includes("its tools are yours")) return { chunks: ["Reading the client's last email now."] };
  if (last.includes("tool_result")) return { chunks: ["Turn Gmail on for me on my page; I'll carry on then."] };
  if (last.includes("email"))
    return {
      chunks: [],
      toolUses: [
        {
          name: "request_connection",
          input: { service: "Gmail", access: ["gmail.read"], why: "ler", next: "read the client's last email" },
        },
      ],
    };
  return { chunks: ["ok"] };
};

/** What a run read back and said: its row (the transcript) and its steps. */
async function runSaid(fx: Fixture, runId: string) {
  const [run] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  const steps = await fx.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, runId));
  return { run, said: JSON.stringify([run, steps.map((s) => s.data)]) };
}

/** The person turns Gmail's reading on for the agent on its page, as they were told. */
async function turnGmailOn(fx: Fixture, connectionId: string) {
  const grants = await listAgentScopes(fx.db, fx.org.id, fx.agent.id);
  await setAgentScopes(
    fx.db,
    fx.owner.id,
    fx.org.id,
    fx.agent.id,
    [...grants, { connectionId, scope: GMAIL_READ }],
    async () => null,
  );
  await drainOutbox(fx.db, fx.handlers);
}

describe("a person's own sign-in: the task waits for Gmail on the agent's page", () => {
  test("signed in from the card: the request waits, the agent says what to do, and turning it on takes the task up", async () => {
    const { http, state } = googleMock();
    f = await setup({
      reply: personalReply as never,
      toolSources: [createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } })],
    });
    await f.db.update(schema.agents).set({ ownerUserId: f.owner.id }).where(eq(schema.agents.id, f.agent.id));
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read the client's last email",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    expect(run?.status).toBe("waiting_input");

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["gmail_read"], true);
    expect(connection.ownerUserId).toBe(f.owner.id);
    await drainOutbox(f.db, f.handlers);

    // Still waiting: the agent read, once, that only the person turns it on and that it goes on by itself then.
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("waiting");
    const first = await runSaid(f, run!.id);
    expect(first.run?.status).toBe("done");
    expect(first.said).toContain("only they turn it on for you");
    expect(first.said).toContain("you're told here and go on with the task by yourself");
    expect(first.said).not.toContain("its tools are yours");
    const runsBefore = (await f.db.select().from(schema.agentRuns)).length;

    await turnGmailOn(f, connection.id);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    const runs = await f.db.select().from(schema.agentRuns);
    expect(runs.length).toBe(runsBefore + 1);
    const next = runs.find((r) => r.id !== run!.id && r.id !== first.run?.id);
    expect((await runSaid(f, next!.id)).said).toContain("read the client's last email");
    expect(await googleTools(f, http, await runContext(f))).toContain("google_gmail_search");
  });

  test("Gmail already in the person's sign-in: no card, no pause, and turning it on takes the task up", async () => {
    const { http, state } = googleMock();
    f = await setup({
      reply: personalReply as never,
      toolSources: [createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } })],
    });
    await f.db.update(schema.agents).set({ ownerUserId: f.owner.id }).where(eq(schema.agents.id, f.agent.id));
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["gmail_read"], true);
    await drainOutbox(f.db, f.handlers);

    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read the client's last email",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    const first = await runSaid(f, run!.id);
    expect(first.run?.status).toBe("done");
    expect(first.said).toContain("only they turn it on for you");
    expect(first.said).toContain("you're told here and go on with the task by yourself");
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request).toMatchObject({ state: "waiting", messageId: null, access: ["gmail.read"] });
    const cards = (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id))).filter(
      (m) => (m.meta.actionCard as { kind?: string } | undefined)?.kind === "connect_app",
    );
    expect(cards).toHaveLength(0);

    const runsBefore = (await f.db.select().from(schema.agentRuns)).length;
    await turnGmailOn(f, connection.id);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    const runs = await f.db.select().from(schema.agentRuns);
    expect(runs.length).toBe(runsBefore + 1);
    const next = runs.find((r) => r.id !== run!.id);
    expect((await runSaid(f, next!.id)).said).toContain("read the client's last email");
  });
});

describe("a person's sign-in that only reads the agenda, asked for mail", () => {
  test("the card widens it first; the request then waits for Gmail on the agent's page, which now offers it", async () => {
    const { http, state } = googleMock();
    f = await setup({
      reply: personalReply as never,
      toolSources: [createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } })],
    });
    await f.db.update(schema.agents).set({ ownerUserId: f.owner.id }).where(eq(schema.agents.id, f.agent.id));
    const { connection } = await signIn(f, http, undefined, true); // the agenda alone, the person's own
    await drainOutbox(f.db, f.handlers);
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev read the client's last email",
    });
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    // Never told to turn on what the page can't offer yet: the card that widens the sign-in, and the run waits on it.
    expect(run?.status).toBe("waiting_input");
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request).toMatchObject({ state: "waiting", bundles: ["gmail_read"], access: ["gmail.read"] });
    const [card] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, request?.messageId ?? ""));
    expect(card?.meta.actionCard).toMatchObject({ params: { connectionId: connection.id, bundles: ["gmail_read"] } });
    const before = (await getAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id)).connectors.find(
      (c) => c.connectionId === connection.id,
    );
    expect(before?.scopes.map((x) => x.scope)).not.toContain(GMAIL_READ);

    // The person allows it from the card: Google gives mail, the page offers it, and the request still waits for it.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const widened = await signIn(f, http, ["calendar_read", "gmail_read"], true);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("waiting");
    const told = await runSaid(f, run!.id);
    expect(told.run?.status).toBe("done");
    expect(told.said).toContain("only they turn it on for you");
    expect(told.said).not.toContain("its tools are yours");
    const page = (await getAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id)).connectors.find(
      (c) => c.connectionId === widened.connection.id,
    );
    expect(page?.scopes.map((x) => x.scope)).toContain(GMAIL_READ);

    // Turned on there: the task goes on with the tools.
    const runsBefore = (await f.db.select().from(schema.agentRuns)).length;
    await turnGmailOn(f, widened.connection.id);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    expect((await f.db.select().from(schema.agentRuns)).length).toBe(runsBefore + 1);
    expect(await googleTools(f, http, await runContext(f))).toContain("google_gmail_search");
  });
});

describe("reconnecting while cards wait", () => {
  test("a card that widens the sign-in follows the new connection; what came settles, the rest keeps its button", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection: first } = await signIn(f, http); // the agenda alone, every agent's
    const call = async (input: Record<string, unknown>) => (await requestTool(f)).call(input);
    await call({ service: "Google Calendar", access: ["calendar.write"], why: "criar", next: "criar" });
    await call({ service: "Google Drive", access: ["drive.write"], why: "salvar", next: "salvar" });
    const rows = await f.db.select().from(schema.connectionRequests);
    expect(rows).toHaveLength(2);
    const cardOf = async (bundle: string) => {
      const row = (await f.db.select().from(schema.connectionRequests)).find((r) => r.bundles.includes(bundle));
      const [m] = await f.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, row?.messageId ?? ""));
      const card = m?.meta.actionCard as { params?: { connectionId?: string } } | undefined;
      return { row, params: card?.params ?? {} };
    };
    expect((await cardOf("drive")).params.connectionId).toBe(first.id);

    // The calendar card is pressed: the sign-in comes back as a new connection with the whole calendar.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendar}`;
    const { connection: second } = await signIn(f, http, ["calendar"]);
    await drainOutbox(f.db, f.handlers);
    const drive = await cardOf("drive");
    expect(drive.row?.state).toBe("waiting");
    expect(drive.params.connectionId).toBe(second.id);
    // The apps read who may press it from that connection (`connectAppMay`): a live one, its people may again.
    expect((await liveGoogle(f)).id).toBe(second.id);
    expect((await cardOf("calendar")).row?.state).toBe("connected");

    // And once a sign-in gives Drive too, that one settles as well.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendar} ${GOOGLE_SCOPES.drive}`;
    await signIn(f, http, ["calendar", "drive"]);
    await drainOutbox(f.db, f.handlers);
    expect((await cardOf("drive")).row?.state).toBe("connected");
  });
});

describe("signing in again from a client that names no bundles", () => {
  test("it asks for what the connection had, never less; a first sign-in still asks for the least", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const all = [
      GOOGLE_SCOPES.calendar,
      GOOGLE_SCOPES.drive,
      GOOGLE_SCOPES.gmailModify,
      GOOGLE_SCOPES.gmailCompose,
      GOOGLE_SCOPES.gmailSend,
    ];
    const fresh = await signIn(f, http);
    expect(askedScopes(fresh.started.authorizeUrl)).toContain(GOOGLE_SCOPES.calendarRead);
    expect(askedScopes(fresh.started.authorizeUrl)).not.toContain(GOOGLE_SCOPES.gmailModify);

    state.granted = `${IDENTITY} ${all.join(" ")}`;
    const full = await signIn(f, http, ["calendar", "drive", "gmail"]);
    await f.db
      .update(schema.connectorConnections)
      .set({ status: "needs_reconnect" })
      .where(eq(schema.connectorConnections.id, full.connection.id));
    // The app was removed at Google: the new consent gives what it asks for, so it asks for all it had.
    const again = await signIn(f, http);
    const asked = askedScopes(again.started.authorizeUrl);
    for (const scope of all) expect(asked).toContain(scope);
    expect(asked).not.toContain(GOOGLE_SCOPES.calendarRead);
    expect(connectionView(again.connection, OAUTH_APPS).grantedBundles).toEqual(
      expect.arrayContaining(["calendar", "drive", "gmail"]),
    );

    // One made before scopes were recorded (it asked for everything) asks for everything the server offers.
    await f.db
      .update(schema.connectorConnections)
      .set({ oauthScopes: null })
      .where(eq(schema.connectorConnections.id, again.connection.id));
    const old = await signIn(f, http);
    for (const scope of all) expect(askedScopes(old.started.authorizeUrl)).toContain(scope);
  });
});

describe("a second need of the same run joins the open request", () => {
  test("writing the agenda after reading mail: one card asks for both, and the run waits for both", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection } = await signIn(f, http); // the agenda alone
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const { call } = await requestTool(f);
    await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler" });
    const second = await call({ service: "Google Calendar", access: ["calendar.write"], why: "criar", next: "criar" });
    expect(second.content).toContain("Added calendar.write");
    const rows = await f.db.select().from(schema.connectionRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.bundles).toEqual(["calendar", "gmail_read"]);
    expect(rows[0]?.access).toEqual(["gmail.read", "calendar.write"]);
    const [card] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, rows[0]?.messageId ?? ""));
    expect(card?.meta.actionCard).toMatchObject({ params: { bundles: ["calendar", "gmail_read"] } });

    // Mail alone came: still waiting for the agenda.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["calendar_read", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("waiting");
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendar} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["calendar", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
  });
});

describe("the meetings hub on the least sign-in", () => {
  const hubDeps = (fx: Fixture, http: typeof fetch) => ({
    db: fx.db,
    keyWrapper: fx.keyWrapper,
    keyWrappers: [fx.keyWrapper],
    connectors: depsOf(fx, http),
  });

  test("the agenda read-only shows in the hub, schedules nothing, and offers the whole calendar to who may", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection } = await signIn(f, http);
    const views = await getMeetingCalendarConnections(hubDeps(f, http), f.owner.id, f.org.id);
    const google = views.find((v) => v.provider === "google_calendar");
    expect(google).toMatchObject({ connected: true, syncable: true, canSchedule: false });
    expect(google?.widen).toEqual({
      connector: "google-workspace",
      connectionId: connection.id,
      bundles: ["calendar"],
    });
    await expect(
      scheduleMeeting(hubDeps(f, http), {
        orgId: f.org.id,
        userId: f.owner.id,
        title: "Sync",
        startAt: new Date(Date.now() + 3600_000).toISOString(),
        durationMinutes: 30,
        calendar: "google_calendar",
        source: "ui",
      }),
    ).rejects.toMatchObject({ code: "meeting_hub.calendar_read_only" });

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendar}`;
    await signIn(f, http, ["calendar"]);
    const after = (await getMeetingCalendarConnections(hubDeps(f, http), f.owner.id, f.org.id)).find(
      (v) => v.provider === "google_calendar",
    );
    expect(after).toMatchObject({ connected: true, canSchedule: true });
    expect(after?.widen).toBeUndefined();
  });

  test("the team's Composio calendar that schedules comes before a native sign-in that only reads", async () => {
    f = await setup();
    const { http } = googleMock();
    const connect: McpConnect = async () =>
      ({ callTool: async () => ({ content: "{}" }), close: async () => {} }) as never;
    const deps = { ...hubDeps(f, http), connectors: { ...depsOf(f, http), connect } };
    await f.db.insert(schema.connectorConnections).values({
      id: randomUUID(),
      orgId: f.org.id,
      connector: "google-calendar",
      label: "Google Calendar",
      serverUrl: "https://backend.composio.dev/v3/mcp/x",
      authType: "none",
      toolPrefix: "gcal",
      createdByUserId: f.owner.id,
    });
    await signIn(f, http); // the agenda read-only
    const google = (await getMeetingCalendarConnections(deps as never, f.owner.id, f.org.id)).find(
      (v) => v.provider === "google_calendar",
    );
    expect(google).toMatchObject({ connected: true, syncable: true, canSchedule: true });
    expect(google?.widen).toBeUndefined();
  });

  test("a team sign-in made by someone who can't change it any more: read, never offered to widen", async () => {
    f = await setup();
    const { http } = googleMock();
    const { connection } = await signIn(f, http);
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await f.db
      .update(schema.connectorConnections)
      .set({ createdByUserId: member.id })
      .where(eq(schema.connectorConnections.id, connection.id));
    const google = (await getMeetingCalendarConnections(hubDeps(f, http), member.id, f.org.id)).find(
      (v) => v.provider === "google_calendar",
    );
    expect(google).toMatchObject({ connected: true, canSchedule: false });
    expect(google?.widen).toBeUndefined();
  });
});

describe("tools follow what this connection asked for", () => {
  test("Google returning Gmail from an earlier consent doesn't bring Gmail to a sign-in for the agenda", async () => {
    f = await setup();
    const { http, state } = googleMock();
    // The same Google account gave this app Gmail before (in another workspace): Google returns it with everything.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http);
    expect(connection.oauthScopes?.split(" ")).not.toContain(GOOGLE_SCOPES.gmailRead);
    expect(connectionView(connection, OAUTH_APPS).grantedBundles).toEqual(["calendar_read"]);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const ctx = await runContext(f);
    expect((await googleTools(f, http, ctx)).some((n) => n.startsWith("google_gmail_"))).toBe(false);

    // Asked for later, the picker keeps what the connection has: the agenda stays.
    const widened = await signIn(f, http, ["calendar_read", "gmail_read"]);
    expect(connectionView(widened.connection, OAUTH_APPS).grantedBundles).toEqual(["calendar_read", "gmail_read"]);
    expect(await googleTools(f, http, ctx)).toContain("google_gmail_search");
  });
});

describe("what an agent is offered follows the sign-in and what it holds", () => {
  test("Gmail is never offered to turn on where the sign-in doesn't read mail: the card widens the sign-in first", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { connection } = await signIn(f, http); // the agenda read-only
    const ctx = await runContext(f);
    const id = `connector:${connection.id}:gmail.read`;
    expect((await missingPermissions(ctx)).some((m) => m.id === id)).toBe(false);
    expect((await createPermissionToolSource().tools(ctx))[0]?.description).not.toContain(id);

    // The way is the Connect card that asks Google for Gmail.
    const { call } = await requestTool(f);
    const asked = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });
    expect(asked.content).toContain("Posted the card to let Google Workspace do more (gmail.read)");

    // Once the sign-in reads mail, Gmail is the agent's to ask for, and turning it on gives its tools.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const widened = await signIn(f, http, ["calendar_read", "gmail_read"]);
    const now = `connector:${widened.connection.id}:gmail.read`;
    expect((await missingPermissions(ctx)).some((m) => m.id === now)).toBe(true);
    const done = await (await createPermissionToolSource().tools(ctx))[0]!.execute({ permission: now }, ctx);
    expect(done.content).toContain("Its tools are yours");
    expect(await googleTools(f, http, ctx)).toContain("google_gmail_search");
  });

  test("an agent given only Gmail doesn't hold the agenda: it asks for the connection, then has the agenda", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["calendar_read", "gmail_read"]);
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const { ctx, call } = await requestTool(f);

    // What it holds is said as it is: mail, never the agenda.
    const mail = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler" });
    expect(mail.content).toContain("is connected and yours already");
    expect(mail.content).toContain("Its sign-in allows: gmail.read.");

    const agenda = await call({ service: "Google Calendar", why: "ver a agenda", next: "listar os eventos de hoje" });
    expect(agenda.isError).toBe(true);
    expect(agenda.content).not.toContain("yours already");
    expect(agenda.content).toContain(`request_permission (permission "connector:${connection.id}")`);
    expect(await f.db.select().from(schema.connectionRequests)).toHaveLength(0);

    // The connection is offered though the agent holds Gmail on it, and giving it brings the agenda.
    const permission = (await createPermissionToolSource().tools(ctx))[0]!;
    expect(permission.description).toContain(`connector:${connection.id} `);
    await permission.execute({ permission: `connector:${connection.id}` }, ctx);
    expect((await googleTools(f, http, ctx)).some((n) => n.startsWith("google_calendar_"))).toBe(true);
    const again = await call({ service: "Google Calendar", why: "ver a agenda", next: "listar" });
    expect(again.content).toContain("is connected and yours already");
  });

  test("a waiting agenda request isn't settled by an agent that holds only Gmail", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["gmail_read"]);
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const { call } = await requestTool(f);
    const card = await call({ service: "Google Calendar", why: "ver a agenda", next: "listar" });
    expect(card.content).toContain("Posted the card to let Google Workspace do more (calendar.read)");

    // The agenda comes to the sign-in: the agent is told to ask for the connection, never that its tools are there.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["calendar_read", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request?.state).toBe("connected");
    // The run had stopped waiting (no model here): the agent reads it as a notice in its conversation.
    const notices = (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id)))
      .map((m) => JSON.stringify([m.body, m.meta]))
      .filter((m) => m.includes("Your request to connect"));
    expect(notices.join()).toContain(`request_permission (permission \\"connector:${(await liveGoogle(f)).id}\\")`);
    expect(notices.join()).not.toContain("its tools are yours");
  });
});

describe("an app that names no bundles answers the cards that wait", () => {
  test("signing in from it asks Google for what the connection had and what the waiting card asks", async () => {
    f = await setup();
    const { http, state } = googleMock();
    await signIn(f, http); // the agenda read-only
    const { call } = await requestTool(f);
    await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const again = await signIn(f, http); // the phone app from the stores: no `bundles`
    const scopes = askedScopes(again.started.authorizeUrl);
    expect(scopes).toContain(GOOGLE_SCOPES.calendarRead);
    expect(scopes).toContain(GOOGLE_SCOPES.gmailRead);
    expect(scopes).not.toContain(GOOGLE_SCOPES.gmailModify);
    expect(connectionView(again.connection, OAUTH_APPS).grantedBundles).toEqual(["calendar_read", "gmail_read"]);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
  });

  test("a card for someone's own sign-in widens that one, never the team's", async () => {
    f = await setup();
    const { http } = googleMock();
    await signIn(f, http, undefined, true); // the owner's own, the agenda read-only
    const { call } = await requestTool(f);
    const card = await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler" });
    expect(card.content).toContain("Posted the card");
    // From an app that names no bundles: the team's sign-in asks for the least, the person's own for the card's Gmail.
    const team = await signIn(f, http);
    expect(askedScopes(team.started.authorizeUrl)).not.toContain(GOOGLE_SCOPES.gmailRead);
    const own = await signIn(f, http, undefined, true);
    expect(askedScopes(own.started.authorizeUrl)).toContain(GOOGLE_SCOPES.gmailRead);
  });
});

describe("a sign-in that only reads mail has its mailbox", () => {
  test("the mailbox exists with its rules, reading only; the whole Gmail turns its writing on", async () => {
    const m = await mailSetup();
    f = m.f;
    m.mail.google = { connector: m.box.connector, poller: m.poller.poller, watch: async () => null } as never;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    await signIn(f, http, ["gmail_read"]);
    const [box] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    expect(box).toMatchObject({ via: "google", address: "ana@acme.com", status: "active", readOnly: true });
    expect(mailAccountView(box!).readOnly).toBe(true);

    // An agent given reading and writing there reads only: writing isn't something this sign-in can do.
    await giveMail(m, box!.id, "read_write", { senders: ["@client.com"] }, true);
    const ctx = await runContext(f);
    const verbs = (await m.tools.list(ctx)).filter((t) => t.name.startsWith("mail_")).map((t) => t.name);
    expect(verbs.some((n) => n.endsWith("_search"))).toBe(true);
    expect(verbs.some((n) => n.endsWith("_read"))).toBe(true);
    expect(verbs.some((n) => /_(send|reply|forward|draft|move|mark|archive|trash)$/.test(n))).toBe(false);

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;
    await signIn(f, http, ["gmail"]);
    const [after] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(after).toMatchObject({ readOnly: false, revokedAt: null });
    const names = (await m.tools.list(ctx)).filter((t) => t.name.startsWith("mail_")).map((t) => t.name);
    expect(names.some((n) => n.endsWith("_send"))).toBe(true);
  });
});

describe("what the person picks on the connection's own Reconectar is what the connection has", () => {
  test("unticking Gmail takes it off the connection, with the agents' Gmail and the mailbox", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection } = await signIn(f, http, ["calendar_read", "gmail_read"]);
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connection.id, scope: GMAIL_READ }]);
    const ctx = await runContext(f);
    expect(await googleTools(f, http, ctx)).toContain("google_gmail_search");
    const [box] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    expect(box?.readOnly).toBe(true);

    // Reconectar with only the agenda ticked; Google (include_granted_scopes) returns Gmail too.
    const { started } = await signIn(f, http, ["calendar_read"], false, true);
    expect(askedScopes(started.authorizeUrl)).not.toContain(GOOGLE_SCOPES.gmailRead);
    const live = await liveGoogle(f);
    expect(live.oauthScopes).not.toContain(GOOGLE_SCOPES.gmailRead);
    expect(connectionView(live, OAUTH_APPS).grantedBundles).toEqual(["calendar_read"]);
    const tools = await googleTools(f, http, ctx);
    expect(tools.some((n) => n.startsWith("google_gmail_"))).toBe(false);
    expect(tools.some((n) => n.startsWith("google_calendar_"))).toBe(true);
    const grants = await listAgentScopes(f.db, f.org.id, f.agent.id);
    expect(grants.some((g) => g.scope === GMAIL_READ)).toBe(false);
    const [gone] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(gone?.revokedAt).not.toBeNull();
  });

  test("connecting the mailbox adds Gmail to what the sign-in has, never in its place", async () => {
    const m = await mailSetup();
    f = m.f;
    m.mail.google = { connector: m.box.connector, poller: m.poller.poller, watch: async () => null } as never;
    const { http } = googleMock();
    await signIn(f, http); // the agenda read-only
    const started = await startGoogleMailConnect({ ...m.deps, oauthApps: OAUTH_APPS, http }, f.owner.id, f.org.id, {
      personal: false,
    });
    const scopes = askedScopes(started.authorizeUrl);
    expect(scopes).toContain(GOOGLE_SCOPES.calendarRead);
    expect(scopes).toContain(GOOGLE_SCOPES.gmailModify);
  });
});

describe("answering a card only widens the sign-in", () => {
  test("a card posted before Google was connected names the connection once it is there, and never takes the agenda", async () => {
    f = await setup();
    const { http, state } = googleMock();
    const { ctx, call } = await requestTool(f);

    // No Google yet: the agent asks for Gmail; the card names no connection to widen.
    await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request).toMatchObject({ state: "waiting", bundles: ["gmail_read"] });
    const cardParams = async () => {
      const [card] = await f.db
        .select({ meta: schema.messages.meta })
        .from(schema.messages)
        .where(eq(schema.messages.id, request?.messageId ?? ""));
      return (card?.meta as { actionCard: { params: Record<string, unknown> } } | undefined)?.actionCard.params ?? {};
    };
    expect((await cardParams()).connectionId).toBeUndefined();

    // Meanwhile an admin connects the team's Google from Settings with the default (the agenda).
    await signIn(f, http, ["calendar_read"]);
    await drainOutbox(f.db, f.handlers);
    const team = await liveGoogle(f);
    expect(await googleTools(f, http, ctx)).toContain("google_calendar_list_events");

    // The request still waits for Gmail, and its card now names the team's sign-in: the apps open it as more of it,
    // with the agenda ticked.
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("waiting");
    const params = await cardParams();
    expect(params.connectionId).toBe(team.id);
    expect(params.bundles).toEqual(["gmail_read"]);
    expect(
      initialGoogleBundles({
        offered: OAUTH_APPS["google-workspace"]?.bundles ?? [],
        granted: connectionView(team, OAUTH_APPS).grantedBundles,
        asked: params.bundles as string[],
      }),
    ).toEqual(["calendar_read", "gmail_read"]);

    // Even a client that sends the card's bundles alone signs in with the agenda kept: the server adds what it has.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { started } = await signIn(f, http, ["gmail_read"]);
    expect(askedScopes(started.authorizeUrl)).toEqual(
      expect.arrayContaining([GOOGLE_SCOPES.calendarRead, GOOGLE_SCOPES.gmailRead]),
    );
    const now = await liveGoogle(f);
    expect(now.oauthScopes).toContain(GOOGLE_SCOPES.calendarRead);
    expect(now.oauthScopes).toContain(GOOGLE_SCOPES.gmailRead);
    expect((await googleTools(f, http, ctx)).some((n) => n.startsWith("google_calendar_"))).toBe(true);
  });

  test("a card asked of the admins is the team's: a member's own sign-in never becomes the one it widens", async () => {
    f = await setup();
    const { http } = googleMock();
    const asker = await addMember(f.db, f.org.id, "member", "pessoa");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: asker.id });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, asker.id, f.org.id, f.general.id, {
      body: "preciso do email",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run?.id ?? "",
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    };
    const src = createConnectionRequestToolSource({ catalog: { oauthApps: OAUTH_APPS } as never });
    const tool = (await src.tools(ctx)).find((t) => t.name === "request_connection");
    await tool?.execute({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" }, ctx);
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request?.askedUserIds).toEqual([f.owner.id]);
    const cardParams = async () => {
      const [card] = await f.db
        .select({ meta: schema.messages.meta })
        .from(schema.messages)
        .where(eq(schema.messages.id, request?.messageId ?? ""));
      return (card?.meta as { actionCard: { params: Record<string, unknown> } } | undefined)?.actionCard.params ?? {};
    };

    // The member connects their own Google for their own agenda meanwhile: the team's card names no sign-in still,
    // so the admin asked presses it and connects the team's.
    const deps = depsOf(f, http);
    const started = await startOAuth(deps, asker.id, f.org.id, "google-workspace", {
      returnTo: "/settings/connectors",
      bundles: ["calendar_read"],
      personal: true,
    });
    await completeOAuth(
      deps,
      { id: asker.id },
      { state: new URL(started.authorizeUrl).searchParams.get("state") ?? "", code: "code" },
    );
    await drainOutbox(f.db, f.handlers);
    expect((await cardParams()).connectionId).toBeUndefined();
    expect((await f.db.select().from(schema.connectionRequests))[0]).toMatchObject({
      state: "waiting",
      askedUserIds: [f.owner.id],
    });

    // The team's Google, connected with the agenda alone: the card now names it, the one its admins change.
    await signIn(f, http, ["calendar_read"]);
    await drainOutbox(f.db, f.handlers);
    const team = await f.db
      .select()
      .from(schema.connectorConnections)
      .where(and(isNull(schema.connectorConnections.ownerUserId), isNull(schema.connectorConnections.revokedAt)));
    expect((await cardParams()).connectionId).toBe(team[0]?.id);
  });

  test("an admin's card is the team's too: their own sign-in for the agenda never becomes the one it widens", async () => {
    f = await setup();
    const { http } = googleMock();
    const { call } = await requestTool(f);
    await call({ service: "Gmail", access: ["gmail.read"], why: "ler", next: "ler o email" });
    const [request] = await f.db.select().from(schema.connectionRequests);
    expect(request?.askedUserIds).toEqual([]);
    await signIn(f, http, ["calendar_read"], true);
    await drainOutbox(f.db, f.handlers);
    const [card] = await f.db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(eq(schema.messages.id, request?.messageId ?? ""));
    const params = (card?.meta as { actionCard: { params: Record<string, unknown> } } | undefined)?.actionCard.params;
    expect(params).toBeDefined();
    expect(params?.connectionId).toBeUndefined();
  });

  test("the picker keeps what the sign-in has outside the connection's own screen", () => {
    const offered = OAUTH_APPS["google-workspace"]?.bundles ?? [];
    const granted = ["calendar_read"];
    // Unticking the agenda, or swapping the whole calendar for reading it, would leave out what it has.
    expect(googleBundleLocked(["calendar_read", "gmail_read"], "calendar_read", granted, offered)).toBe(true);
    expect(googleBundleLocked(["calendar", "gmail_read"], "calendar", granted, offered)).toBe(true);
    // Adding, widening and dropping what the card itself asked for stay free.
    expect(googleBundleLocked(["calendar_read", "gmail_read"], "gmail_read", granted, offered)).toBe(false);
    expect(googleBundleLocked(["calendar_read"], "calendar", granted, offered)).toBe(false);
    expect(googleBundleLocked(["calendar_read"], "drive_file", granted, offered)).toBe(false);
    // The connection's own Reconectar keeps nothing back.
    expect(googleBundleLocked(["calendar_read", "gmail_read"], "calendar_read", [], offered)).toBe(false);
  });

  test("only the connection's own Reconectar picks exactly; the gallery's Conectar with a sign-in there only widens", () => {
    expect(googlePicksExactly({ ownReconnect: true })).toBe(true);
    // The gallery opens a connected Google as a new sign-in of it, never as its own Reconectar.
    expect(googlePicksExactly({ ownReconnect: false })).toBe(false);
    // A card asking, even on the connection's own sign-in, widens.
    expect(googlePicksExactly({ ownReconnect: true, asked: ["gmail_read"] })).toBe(false);
  });
});

describe("a mailbox stays with the owner of the sign-in that has it", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;

  test("a person signing the team's address in as their own never takes, narrows nor revokes the team's mailbox", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${FULL_GMAIL}`;
    const { connection: team } = await signIn(f, http, ["calendar_read", "gmail"]);
    const [box] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    expect(box).toMatchObject({ via: "google", connectorConnectionId: team.id, readOnly: false });

    // The same account as a person's own, reading mail only.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead} ${FULL_GMAIL}`;
    const { connection: mine } = await signIn(f, http, ["gmail_read"], true);
    expect(mine.ownerUserId).toBe(f.owner.id);
    const [kept] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(kept).toMatchObject({ connectorConnectionId: team.id, readOnly: false, revokedAt: null });

    // Their own signed in again with the agenda alone: the team's mailbox stays.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead}`;
    await signIn(f, http, ["calendar_read"], true, true);
    const [still] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(still).toMatchObject({ connectorConnectionId: team.id, readOnly: false, revokedAt: null });
  });

  test("the team's sign-in of a person's address gets its own mailbox beside theirs, never theirs", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection: mine } = await signIn(f, http, ["gmail_read"], true);
    const [box] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    expect(box).toMatchObject({ connectorConnectionId: mine.id, readOnly: true, ownerKey: f.owner.id });

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${FULL_GMAIL}`;
    const { connection: team } = await signIn(f, http, ["calendar_read", "gmail"]);
    const [kept] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(kept).toMatchObject({ connectorConnectionId: mine.id, readOnly: true, revokedAt: null });
    const [teams] = await f.db
      .select()
      .from(schema.mailAccounts)
      .where(and(eq(schema.mailAccounts.connectorConnectionId, team.id), isNull(schema.mailAccounts.revokedAt)));
    expect(teams).toMatchObject({ address: box!.address, readOnly: false, ownerKey: "" });
  });

  test("a mailbox whose sign-in is gone stays its owner's: another owner's sign-in makes its own, its owner's takes it back", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection: mine } = await signIn(f, http, ["gmail_read"], true);
    const [box] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    // The person's sign-in is gone and left its mailbox behind: the team's sign-in of the address never takes it (its
    // rules and agents were the person's to give), and makes its own beside it.
    await f.db
      .update(schema.connectorConnections)
      .set({ revokedAt: new Date() })
      .where(eq(schema.connectorConnections.id, mine.id));
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${FULL_GMAIL}`;
    const { connection: team } = await signIn(f, http, ["calendar_read", "gmail"]);
    const [kept] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(kept).toMatchObject({ connectorConnectionId: mine.id, ownerKey: f.owner.id, revokedAt: null });
    const teams = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === team.id);
    expect(teams).toMatchObject({ ownerKey: "", readOnly: false });
    expect(teams?.id).not.toBe(box!.id);

    // The person's next sign-in of the address takes their own back, with its rules.
    const { connection: again } = await signIn(f, http, ["gmail"], true);
    const [back] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, box!.id));
    expect(back).toMatchObject({ connectorConnectionId: again.id, ownerKey: f.owner.id, readOnly: false });
    expect(await liveMailboxes(f)).toHaveLength(2);
    await expectEveryGmailSignInHasItsMailbox(f);
  });
});

/** The workspace's mailboxes in force now. */
const liveMailboxes = (fx: Fixture) =>
  fx.db
    .select()
    .from(schema.mailAccounts)
    .where(and(eq(schema.mailAccounts.orgId, fx.org.id), isNull(schema.mailAccounts.revokedAt)));

/**
 * Every live Google sign-in that reads mail has a mailbox of its own, of its owner (docs/adr/doug-0099-native-google-
 * workspace.md, addendum 2026-12-17): one per address and owner.
 */
async function expectEveryGmailSignInHasItsMailbox(fx: Fixture) {
  const signIns = await fx.db
    .select()
    .from(schema.connectorConnections)
    .where(
      and(
        eq(schema.connectorConnections.orgId, fx.org.id),
        eq(schema.connectorConnections.connector, "google-workspace"),
        isNull(schema.connectorConnections.revokedAt),
      ),
    );
  const boxes = await liveMailboxes(fx);
  for (const c of signIns) {
    const scopes = c.oauthScopes ?? "";
    const reads = scopes.includes(GOOGLE_SCOPES.gmailModify) || scopes.includes(GOOGLE_SCOPES.gmailRead);
    const its = boxes.filter((b) => b.connectorConnectionId === c.id);
    expect(its).toHaveLength(reads ? 1 : 0);
    if (reads) expect(its[0]?.ownerKey).toBe(c.ownerUserId ?? "");
  }
}

/** A team agent's Gmail search on `connectionId`, as a run calls it: the error it was refused with, if any. */
async function gmailSearchRefusal(fx: Fixture, http: typeof fetch, ctx: ToolContext, connectionId: string) {
  const [c] = await fx.db
    .select()
    .from(schema.connectorConnections)
    .where(eq(schema.connectorConnections.id, connectionId));
  const source = createNativeConnectorToolSource({ ...depsOf(fx, http), artifacts: fx.artifactDeps });
  const tool = (await source.tools(ctx)).find(
    (t) => t.name.endsWith("_gmail_search") && t.name.includes(c?.toolPrefix ?? "?"),
  );
  if (!tool) throw new Error("no Gmail search on that sign-in");
  try {
    const out = await tool.execute({ query: "pedido" }, ctx);
    return out.isError ? out.content : "";
  } catch (error) {
    return String(error);
  }
}

describe("a person's own sign-in of an address and the team's each keep their mailbox", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;

  test("both sign-ins have their mailbox, each read with its own rules, and one going leaves the other", async () => {
    f = await setup();
    const { http, state } = googleMock();

    // A person signs the shared address in as their own with the whole Gmail first, then the team signs it in too.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${FULL_GMAIL}`;
    const { connection: mine } = await signIn(f, http, ["calendar_read", "gmail"], true);
    const { connection: team } = await signIn(f, http, ["calendar_read", "gmail"]);
    expect(team.ownerUserId).toBeNull();
    expect(await liveMailboxes(f)).toHaveLength(2);
    await expectEveryGmailSignInHasItsMailbox(f);
    const boxOf = async (connectionId: string) =>
      (await liveMailboxes(f)).find((b) => b.connectorConnectionId === connectionId);
    const personalBox = await boxOf(mine.id);
    const teamBox = await boxOf(team.id);
    expect(personalBox).toMatchObject({ readOnly: false, ownerKey: f.owner.id });
    expect(teamBox).toMatchObject({ readOnly: false, ownerKey: "" });

    // A team agent with Gmail on the team's sign-in reads by the team's mailbox, never by the person's.
    await f.db.insert(schema.agentScopes).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      connectionId: team.id,
      scope: GMAIL_READ,
    });
    const ctx = await runContext(f);
    await f.db
      .update(schema.mailAccounts)
      .set({ offActions: ["search"] })
      .where(eq(schema.mailAccounts.id, personalBox!.id));
    expect(await gmailSearchRefusal(f, http, ctx, team.id)).not.toContain("turned off");
    await f.db
      .update(schema.mailAccounts)
      .set({ offActions: ["search"] })
      .where(eq(schema.mailAccounts.id, teamBox!.id));
    expect(await gmailSearchRefusal(f, http, ctx, team.id)).toContain("turned off");

    // The person takes Gmail off their own sign-in on its own screen: their mailbox goes, the team's stays.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead}`;
    await signIn(f, http, ["calendar_read"], true, true);
    const left = await liveMailboxes(f);
    expect(left.map((b) => b.id)).toEqual([teamBox!.id]);
    await expectEveryGmailSignInHasItsMailbox(f);
    expect((await googleTools(f, http, ctx)).some((n) => n.endsWith("_gmail_search"))).toBe(true);
  });

  test("the team's first, then a person's own: the person's mailbox is theirs, and the team dropping Gmail leaves it", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${FULL_GMAIL}`;
    const { connection: team } = await signIn(f, http, ["calendar_read", "gmail"]);
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const { connection: mine } = await signIn(f, http, ["calendar_read", "gmail_read"], true);
    await expectEveryGmailSignInHasItsMailbox(f);
    const personal = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === mine.id);
    expect(personal).toMatchObject({ readOnly: true, ownerKey: f.owner.id });

    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead}`;
    await signIn(f, http, ["calendar_read"], false, true);
    const left = await liveMailboxes(f);
    expect(left.map((b) => b.id)).toEqual([personal!.id]);
    // Signing in again makes the team's connection anew, in place of the one before.
    const [teamNow] = await f.db
      .select()
      .from(schema.connectorConnections)
      .where(
        and(
          eq(schema.connectorConnections.orgId, f.org.id),
          isNull(schema.connectorConnections.ownerUserId),
          isNull(schema.connectorConnections.revokedAt),
        ),
      );
    expect(teamNow?.id).not.toBe(team.id);
    expect(teamNow?.oauthScopes).not.toContain(GOOGLE_SCOPES.gmailModify);
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("new mail of the address reaches each mailbox's routines, with each one's rules", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const { connection: mine } = await signIn(f, http, ["gmail"], true);
    const { connection: team } = await signIn(f, http, ["gmail"]);
    const boxes = await liveMailboxes(f);
    const personalBox = boxes.find((b) => b.connectorConnectionId === mine.id);
    const teamBox = boxes.find((b) => b.connectorConnectionId === team.id);

    const arrived = [
      {
        id: "m-1",
        threadId: "t-1",
        from: { address: "cliente@fora.com", name: "Cliente" },
        to: [],
        cc: [],
        subject: "Pedido",
        snippet: "Segue o pedido",
        date: new Date().toISOString(),
        unread: true,
        hasAttachments: false,
        folder: "INBOX",
      },
    ];
    const box = createFakeMailConnector();
    const mail: MailAdapters = {
      composio: null,
      imap: null,
      google: {
        connector: box.connector,
        poller: {
          newMessages: async () => ({ messages: arrived, state: { lastUid: 0, uidValidity: 0, cursor: "2" } }),
        },
        watch: async () => ({ historyId: "1", expiration: new Date(Date.now() + 86_400_000) }),
      },
    };
    const policy = {
      folders: [],
      windowDays: null,
      allowedRecipients: [],
      dailySendCap: 25,
      sendWithoutAsking: false,
      fromAddress: null,
    };
    // The person lets the agent read only their boss's mail in their own mailbox; the team's reads any sender.
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, personalBox!.id, {
      level: "read",
      canDelete: false,
      policy: { ...policy, senders: ["chefe@acme.com"] },
    });
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, teamBox!.id, {
      level: "read",
      canDelete: false,
      policy: { ...policy, senders: [] },
    });
    const routineOn = (accountId: string) =>
      createRoutine({ db: f.db, pubsub: f.pubsub, mail, keyWrappers: [f.keyWrapper] }, f.owner.id, f.org.id, {
        agentId: f.agent.id,
        prompt: "Cuide do e-mail novo",
        target: { type: "dm" },
        trigger: { type: "email", accountId, folder: "INBOX" },
      });
    await routineOn(personalBox!.id);
    await routineOn(teamBox!.id);

    const deps: MailDeps = { ...depsOf(f, http), mail };
    const result = await pollGoogleMailboxByAddress(deps, personalBox!.address);
    // Both mailboxes' watches are read; the message reaches the team's (any sender), not the person's (their boss's).
    expect(result.checked).toBe(2);
    const seen = await f.db.select().from(schema.mailSeen);
    const watches = await f.db.select().from(schema.mailWatches);
    const watchesOf = (accountId: string) => watches.filter((w) => w.accountId === accountId).map((w) => w.id);
    expect(watchesOf(teamBox!.id)).toHaveLength(1);
    expect(seen.map((r) => r.watchId)).toEqual(watchesOf(teamBox!.id));
  });
});

describe("a mailbox is its owner's whatever it reads through", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;

  /** A person's Gmail through Composio (ADR 0038: theirs), with the agent's rules and a "new email" routine on it. */
  async function composioMailbox(m: MailFixture) {
    const { accountId } = await gmailAccount(m, "ana@acme.com");
    await giveMail(m, accountId, "read", { senders: ["chefe@acme.com"], windowDays: 7 });
    await createRoutine(
      { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail, keyWrappers: m.deps.keyWrappers },
      m.f.owner.id,
      m.f.org.id,
      {
        agentId: m.f.agent.id,
        prompt: "Cuide do e-mail novo",
        target: { type: "dm" },
        trigger: { type: "email", accountId, folder: "INBOX" },
      },
    );
    return accountId;
  }

  test("the migration notice on the person's own page: no second mailbox, the switch carries the rules and routines", async () => {
    const m = await mailSetup();
    f = m.f;
    const accountId = await composioMailbox(m);
    const [composioBox] = await liveMailboxes(f);
    expect(composioBox).toMatchObject({ id: accountId, via: "composio", ownerKey: f.owner.id });

    // "Conectar Google" on the notice signs the person's own Google in, with Gmail.
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const { connection: mine } = await signIn(f, http, ["gmail"], true);
    expect(mine.ownerUserId).toBe(f.owner.id);
    // Their Composio mailbox of the address is found as theirs: no second, empty one beside it.
    expect((await liveMailboxes(f)).map((b) => b.id)).toEqual([accountId]);

    // Until the switch, the sign-in's Gmail reads by the rules the person put on that mailbox.
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: mine.id, scope: GMAIL_READ });
    const ctx = await runContext(f);
    await f.db
      .update(schema.mailAccounts)
      .set({ offActions: ["search"] })
      .where(eq(schema.mailAccounts.id, accountId));
    expect(await gmailSearchRefusal(f, http, ctx, mine.id)).toContain("turned off");
    await f.db.update(schema.mailAccounts).set({ offActions: [] }).where(eq(schema.mailAccounts.id, accountId));

    // "Mudar para Google" moves the same mailbox onto the sign-in, with its rules, routine and the agent's access.
    const moved = await migrateComposioGmailToGoogle({ ...m.deps, http }, f.owner.id, f.org.id, accountId, mine.id);
    expect(moved.id).toBe(accountId);
    const after = await liveMailboxes(f);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: accountId,
      via: "google",
      connectorConnectionId: mine.id,
      ownerKey: f.owner.id,
    });
    await expectEveryGmailSignInHasItsMailbox(f);
    const [rules] = await f.db
      .select()
      .from(schema.mailAgentPolicies)
      .where(eq(schema.mailAgentPolicies.accountId, accountId));
    expect(rules).toMatchObject({ agentId: f.agent.id, senders: ["chefe@acme.com"], windowDays: 7 });
    const watches = await f.db.select().from(schema.mailWatches).where(eq(schema.mailWatches.accountId, accountId));
    expect(watches).toHaveLength(1);
    expect(watches[0]?.status).toBe("active");
    const grants = await f.db
      .select()
      .from(schema.agentScopes)
      .where(and(eq(schema.agentScopes.agentId, f.agent.id), eq(schema.agentScopes.connectionId, accountId)));
    expect(grants.map((g) => g.scope)).toContain("mail:read");
  });

  test("a Composio mailbox from before owners takes the place of the empty one its person's sign-in made; one that serves an agent refuses", async () => {
    const m = await mailSetup();
    f = m.f;
    const accountId = await composioMailbox(m);
    // As a database that ran before Composio mailboxes had their owner written: the person's sign-in makes its own.
    await f.db.update(schema.mailAccounts).set({ ownerKey: "" }).where(eq(schema.mailAccounts.id, accountId));
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const { connection: mine } = await signIn(f, http, ["gmail"], true);
    const made = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === mine.id);
    expect(made).toMatchObject({ ownerKey: f.owner.id, via: "google" });

    // Once an agent reads that one, it is the person's mailbox for good: the switch would take it, and is refused.
    await giveMail(m, made!.id, "read");
    const switching = () => migrateComposioGmailToGoogle({ ...m.deps, http }, f.owner.id, f.org.id, accountId, mine.id);
    await expect(switching()).rejects.toMatchObject({ code: "mail.already_connected" });
    await giveMail(m, made!.id, "none");
    await f.db.delete(schema.mailAgentPolicies).where(eq(schema.mailAgentPolicies.accountId, made!.id));

    await switching();
    const after = await liveMailboxes(f);
    expect(after.map((b) => b.id)).toEqual([accountId]);
    expect(after[0]).toMatchObject({ via: "google", connectorConnectionId: mine.id, ownerKey: f.owner.id });
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("the boot fills the owner of a Composio or IMAP mailbox from who connected it, once", async () => {
    const m = await mailSetup();
    f = m.f;
    const accountId = await composioMailbox(m);
    const imap = await imapAccount(m, "suporte@example.com");
    // As a mailbox made before the column held it.
    await f.db.update(schema.mailAccounts).set({ ownerKey: "" });
    const boot = EXTRA_COLUMNS.filter((statement) => statement.includes('"owner_key"'));
    for (const statement of [...boot, ...boot]) await f.db.execute(sql.raw(statement));
    const boxes = await liveMailboxes(f);
    expect(boxes.find((b) => b.id === accountId)?.ownerKey).toBe(f.owner.id);
    expect(boxes.find((b) => b.id === imap.id)?.ownerKey).toBe(f.owner.id);
  });
});

describe("one mailbox per address and owner, in every path", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;

  async function signInAs(fx: Fixture, http: typeof fetch, actor: string, personal: boolean) {
    const deps = depsOf(fx, http);
    const started = await startOAuth(deps, actor, fx.org.id, "google-workspace", {
      returnTo: "/settings/connectors",
      bundles: ["gmail"],
      ...(personal ? { personal: true } : {}),
    });
    const s = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    return (await completeOAuth(deps, { id: actor }, { state: s, code: "code" })).connection;
  }

  /** `actor`'s own Gmail of ana@acme.com through Composio (ADR 0038: theirs). */
  async function composioAs(m: MailFixture, actor: string) {
    const started = await startComposioConnect(m.deps, actor, m.f.org.id, { provider: "gmail" });
    const link = m.composio.state.links.at(-1);
    if (!link) throw new Error("no connect link");
    m.composio.activate(link.connectedAccountId, "ana@acme.com");
    await completeComposioConnect(m.deps, started.accountId);
    return started.accountId;
  }

  test("'Mudar para Google' takes only the mailbox's owner's own sign-in, switched by them: never someone else's", async () => {
    const m = await mailSetup();
    f = m.f;
    const mia = await addMember(f.db, f.org.id, "member", "Mia");
    const accountId = await composioAs(m, mia.id);
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    // Bia signs the address in as her own: her mailbox, empty.
    const bia = await addMember(f.db, f.org.id, "member", "Bia");
    const biaSignIn = await signInAs(f, http, bia.id, true);
    const biaBox = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === biaSignIn.id);
    expect(biaBox).toMatchObject({ ownerKey: bia.id, via: "google" });
    const team = await signInAs(f, http, f.owner.id, false);
    const switching = (actor: string, connectionId: string) =>
      migrateComposioGmailToGoogle({ ...m.deps, http }, actor, f.org.id, accountId, connectionId);

    // Bia's sign-in is refused to Mia and to an admin alike, and so is the team's: Mia's mailbox is Mia's.
    for (const [actor, connectionId] of [
      [mia.id, biaSignIn.id],
      [f.owner.id, biaSignIn.id],
      [f.owner.id, team.id],
    ] as const) {
      await expect(switching(actor, connectionId)).rejects.toMatchObject({ code: "mail.other_owner" });
    }
    const untouched = await liveMailboxes(f);
    expect(untouched.find((b) => b.id === biaBox!.id)).toMatchObject({
      connectorConnectionId: biaSignIn.id,
      ownerKey: bia.id,
    });
    expect(untouched.find((b) => b.id === accountId)).toMatchObject({ via: "composio", ownerKey: mia.id });

    // Mia's own sign-in: an admin doesn't switch it for her; she does.
    const miaSignIn = await signInAs(f, http, mia.id, true);
    await expect(switching(f.owner.id, miaSignIn.id)).rejects.toMatchObject({ code: "mail.other_owner" });
    await switching(mia.id, miaSignIn.id);
    const after = await liveMailboxes(f);
    expect(after).toHaveLength(3);
    expect(after.find((b) => b.id === accountId)).toMatchObject({
      via: "google",
      connectorConnectionId: miaSignIn.id,
      ownerKey: mia.id,
      createdByUserId: mia.id,
    });
    expect(after.find((b) => b.id === biaBox!.id)?.connectorConnectionId).toBe(biaSignIn.id);
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("a mailbox of the team's goes only onto the team's sign-in, by who manages connectors", async () => {
    const m = await mailSetup();
    f = m.f;
    const accountId = await composioAs(m, f.owner.id);
    // A Composio mailbox nobody owns (its person gone before owners were written): the team's.
    await f.db
      .update(schema.mailAccounts)
      .set({ ownerKey: "", createdByUserId: null })
      .where(eq(schema.mailAccounts.id, accountId));
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const mine = await signInAs(f, http, f.owner.id, true);
    const team = await signInAs(f, http, f.owner.id, false);
    const switching = (connectionId: string) =>
      migrateComposioGmailToGoogle({ ...m.deps, http }, f.owner.id, f.org.id, accountId, connectionId);
    await expect(switching(mine.id)).rejects.toMatchObject({ code: "mail.other_owner" });
    await switching(team.id);
    const moved = (await liveMailboxes(f)).find((b) => b.id === accountId);
    expect(moved).toMatchObject({ via: "google", connectorConnectionId: team.id, ownerKey: "" });
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("Reconectar on a person's Composio mailbox keeps it beside the team's mailbox of the address", async () => {
    const m = await mailSetup();
    f = m.f;
    const accountId = await composioAs(m, f.owner.id);
    await giveMail(m, accountId, "read", { senders: ["chefe@acme.com"] });
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const team = await signInAs(f, http, f.owner.id, false);
    const teamBox = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === team.id);
    expect(teamBox).toMatchObject({ ownerKey: "", via: "google" });

    // Composio asks to sign in again; the person does, into the same address.
    await f.db
      .update(schema.mailAccounts)
      .set({ status: "needs_reconnect" })
      .where(eq(schema.mailAccounts.id, accountId));
    const again = await startComposioConnect(m.deps, f.owner.id, f.org.id, { provider: "gmail", accountId });
    const relink = m.composio.state.links.at(-1)!;
    m.composio.activate(relink.connectedAccountId, "ana@acme.com");
    const done = await completeComposioConnect(m.deps, again.accountId);

    expect(done.ok).toBe(true);
    const [kept] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, accountId));
    expect(kept).toMatchObject({ status: "active", revokedAt: null, lastError: null, ownerKey: f.owner.id });
    const [rules] = await f.db
      .select()
      .from(schema.mailAgentPolicies)
      .where(eq(schema.mailAgentPolicies.accountId, accountId));
    expect(rules?.senders).toEqual(["chefe@acme.com"]);
    expect((await liveMailboxes(f)).find((b) => b.id === teamBox!.id)?.revokedAt).toBeNull();
  });

  test("a new IMAP or Composio mailbox is refused only by its own owner's mailbox of the address", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    await signInAs(f, http, f.owner.id, false);
    // The team's mailbox of the address doesn't stand in a person's way.
    const imap = await imapAccount(m, "ana@acme.com");
    expect(imap.address).toBe("ana@acme.com");
    // The person's own one does: a second of theirs, by IMAP or Composio, is refused.
    await expect(imapAccount(m, "ana@acme.com")).rejects.toMatchObject({ code: "mail.already_connected" });
    const second = await startComposioConnect(m.deps, f.owner.id, f.org.id, { provider: "gmail" });
    m.composio.activate(m.composio.state.links.at(-1)!.connectedAccountId, "ana@acme.com");
    expect((await completeComposioConnect(m.deps, second.accountId)).ok).toBe(false);
    const [gone] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, second.accountId));
    expect(gone?.lastError).toBe("already_connected");
    expect(await liveMailboxes(f)).toHaveLength(2);
  });
});

describe("two mailboxes of one address are told apart", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;

  async function signInAs(fx: Fixture, http: typeof fetch, actor: string, personal: boolean) {
    const deps = depsOf(fx, http);
    const started = await startOAuth(deps, actor, fx.org.id, "google-workspace", {
      returnTo: "/settings/connectors",
      bundles: ["gmail"],
      ...(personal ? { personal: true } : {}),
    });
    const s = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    return (await completeOAuth(deps, { id: actor }, { state: s, code: "code" })).connection;
  }

  /** The member's own mailbox of the address and the team's, each owner letting the agent read theirs. */
  async function twoMailboxes() {
    f = await setup();
    const mia = await addMember(f.db, f.org.id, "member", "Mia");
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const hers = await signInAs(f, http, mia.id, true);
    const team = await signInAs(f, http, f.owner.id, false);
    const boxes = await liveMailboxes(f);
    const miaBox = boxes.find((b) => b.connectorConnectionId === hers.id)!;
    const teamBox = boxes.find((b) => b.connectorConnectionId === team.id)!;
    const letRead = (box: typeof miaBox, level: "read" | "none") =>
      setAgentMail(f.db, box.ownerKey || f.owner.id, f.org.id, f.agent.id, box.id, {
        level,
        canDelete: false,
        policy: {
          folders: [],
          senders: [],
          windowDays: null,
          allowedRecipients: [],
          dailySendCap: 0,
          sendWithoutAsking: false,
          fromAddress: null,
        },
      });
    await letRead(miaBox, "read");
    await letRead(teamBox, "read");
    const ctx = await runContext(f);
    const tools = await createScheduleToolSource({
      pubsub: f.pubsub,
      context: f.context,
      hooks: { publicUrl: "https://agentes.test", secret: "x".repeat(32) },
    }).tools(ctx);
    const create = tools.find((t) => t.name === "create_routine");
    if (!create) throw new Error("no create_routine");
    const watch = (mailbox: string) =>
      create.execute({ prompt: `Resuma o e-mail novo de ${mailbox}.`, trigger: { type: "email", mailbox } }, ctx);
    return { miaBox, teamBox, watch, letRead };
  }

  const watchedBy = async (fx: Fixture) =>
    (await fx.db.select().from(schema.mailWatches).where(eq(schema.mailWatches.orgId, fx.org.id))).map(
      (w) => w.accountId,
    );

  test("an agent reading both is told whose each is and its id, and the id makes the routine", async () => {
    const { miaBox, teamBox, watch, letRead } = await twoMailboxes();
    const asked = await watch(miaBox.address);
    expect(asked.isError).toBe(true);
    expect(asked.content).toContain(`(Mia's, id ${miaBox.id})`);
    expect(asked.content).toContain(`(the team's, id ${teamBox.id})`);

    const made = await watch(miaBox.id);
    expect(made.isError).toBeFalsy();
    expect(await watchedBy(f)).toEqual([miaBox.id]);
    // The whole choice, copied as it was told, names it too.
    const again = await watch(`${teamBox.address} (the team's, id ${teamBox.id})`);
    expect(again.isError).toBeFalsy();
    expect((await watchedBy(f)).sort()).toEqual([miaBox.id, teamBox.id].sort());

    // Mia takes her mailbox from the agent: the address now names the only one it reads, without asking.
    await letRead(miaBox, "none");
    const only = await watch(` ${teamBox.address}`);
    expect(only.isError).toBeFalsy();
    expect((await watchedBy(f)).filter((id) => id === teamBox.id)).toHaveLength(2);
  });

  test("propose_agent names the asker's two mailboxes of an address apart, and takes either by its id", async () => {
    f = await setup();
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    // The owner signs the address in as their own and for the team: both are mailboxes they connected.
    const mine = await signInAs(f, http, f.owner.id, true);
    await signInAs(f, http, f.owner.id, false);
    const boxes = await liveMailboxes(f);
    const own = boxes.find((b) => b.connectorConnectionId === mine.id)!;
    const team = boxes.find((b) => b.id !== own.id)!;
    const at = { orgId: f.org.id, channelId: f.general.id, personId: f.owner.id };
    const draft = (connector: string) =>
      checkAgentDraft({ db: f.db }, at, {
        name: "Caixa",
        handle: "caixa",
        instructions: "Lê o e-mail.",
        access: [{ connector, level: "read" }],
        ...AGENT_GOAL,
      });
    const refused = await draft(own.address).catch((e: Error) => e.message);
    expect(refused).toContain(`(${f.owner.name}'s, id ${own.id})`);
    expect(refused).toContain(`(the team's, id ${team.id})`);
    expect((await draft(team.id)).mail?.map((b) => b.accountId)).toEqual([team.id]);
  });
});

describe("whose a mailbox is decides, never who signed it in (owner_key)", () => {
  const FULL_GMAIL = `${GOOGLE_SCOPES.gmailModify} ${GOOGLE_SCOPES.gmailCompose} ${GOOGLE_SCOPES.gmailSend}`;
  const POLICY = {
    folders: [],
    senders: [],
    windowDays: null,
    allowedRecipients: [],
    dailySendCap: 25,
    sendWithoutAsking: false,
    fromAddress: null,
  };

  async function signInAs(
    fx: Fixture,
    http: typeof fetch,
    actor: string,
    bundles: string[],
    options: { personal?: boolean; exact?: boolean } = {},
  ) {
    const deps = depsOf(fx, http);
    const started = await startOAuth(deps, actor, fx.org.id, "google-workspace", {
      returnTo: "/settings/connectors",
      bundles,
      ...(options.personal ? { personal: true } : {}),
      ...(options.exact ? { exact: true } : {}),
    });
    const s = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    return (await completeOAuth(deps, { id: actor }, { state: s, code: "code" })).connection;
  }

  const grantsOn = (fx: Fixture, accountId: string) =>
    fx.db
      .select()
      .from(schema.agentScopes)
      .where(and(eq(schema.agentScopes.orgId, fx.org.id), eq(schema.agentScopes.connectionId, accountId)));

  /** `actor`'s own Gmail of `address` through Composio (ADR 0038: theirs). */
  async function composioAs(m: MailFixture, actor: string, address = "ana@acme.com") {
    const started = await startComposioConnect(m.deps, actor, m.f.org.id, { provider: "gmail" });
    const link = m.composio.state.links.at(-1);
    if (!link) throw new Error("no connect link");
    m.composio.activate(link.connectedAccountId, address);
    await completeComposioConnect(m.deps, started.accountId);
    return { accountId: started.accountId, connectedAccountId: link.connectedAccountId };
  }

  test("'Mover para o time' takes the sign-in's mailbox along: the person's own sign-in later never takes it back", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const mine = await signInAs(f, http, f.owner.id, ["gmail"], { personal: true });
    const [box] = await liveMailboxes(f);
    expect(box).toMatchObject({ connectorConnectionId: mine.id, ownerKey: f.owner.id });
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, box!.id, {
      level: "read_write",
      canDelete: false,
      policy: POLICY,
    });

    await moveConnectionToTeam(f.db, f.owner.id, f.org.id, mine.id);
    // The mailbox is the team's now, with its agents and rules.
    expect(await liveMailboxes(f)).toEqual([expect.objectContaining({ id: box!.id, ownerKey: "" })]);
    expect((await grantsOn(f, box!.id)).length).toBeGreaterThan(0);
    await expectEveryGmailSignInHasItsMailbox(f);
    expect(mailboxChoiceOwner(await listMailAccounts(f.db, f.owner.id, f.org.id), box!.id)).toBeNull();

    // The same person answers a Gmail card with their own Google, read only: a mailbox of their own, the team's intact.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.gmailRead}`;
    const personal = await signInAs(f, http, f.owner.id, ["gmail_read"], { personal: true });
    const team = (await liveMailboxes(f)).find((b) => b.id === box!.id);
    expect(team).toMatchObject({ connectorConnectionId: mine.id, ownerKey: "", readOnly: false });
    expect((await liveMailboxes(f)).find((b) => b.connectorConnectionId === personal.id)).toMatchObject({
      ownerKey: f.owner.id,
      readOnly: true,
    });
    await expectEveryGmailSignInHasItsMailbox(f);

    // Taking Gmail off their own sign-in takes only their own mailbox.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead}`;
    await signInAs(f, http, f.owner.id, ["calendar_read"], { personal: true, exact: true });
    expect((await liveMailboxes(f)).map((b) => b.id)).toEqual([box!.id]);
    expect((await grantsOn(f, box!.id)).length).toBeGreaterThan(0);
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("moving to the team: the team's mailbox of the address that nothing uses gives way; two in use refuse the move", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    // The team's own mailbox of the address, from before owners (a Composio one with no person).
    const { accountId: teamBox } = await composioAs(m, f.owner.id);
    await f.db
      .update(schema.mailAccounts)
      .set({ ownerKey: "", createdByUserId: null })
      .where(eq(schema.mailAccounts.id, teamBox));
    const mine = await signInAs(f, http, f.owner.id, ["gmail"], { personal: true });
    const box = (await liveMailboxes(f)).find((b) => b.connectorConnectionId === mine.id);
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, box!.id, {
      level: "read",
      canDelete: false,
      policy: POLICY,
    });
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, teamBox, {
      level: "read",
      canDelete: false,
      policy: POLICY,
    });

    // Both in use: refused, and nothing moved.
    await expect(moveConnectionToTeam(f.db, f.owner.id, f.org.id, mine.id)).rejects.toMatchObject({
      code: "connector.move_mailbox_taken",
    });
    const [still] = await f.db
      .select()
      .from(schema.connectorConnections)
      .where(eq(schema.connectorConnections.id, mine.id));
    expect(still?.ownerUserId).toBe(f.owner.id);
    expect((await liveMailboxes(f)).map((b) => [b.id, b.ownerKey]).sort()).toEqual(
      [
        [box!.id, f.owner.id],
        [teamBox, ""],
      ].sort(),
    );

    // The team's one emptied: it gives way, and the sign-in's goes to the team with its agents.
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, teamBox, {
      level: "none",
      canDelete: false,
      policy: POLICY,
    });
    await f.db.delete(schema.mailAgentPolicies).where(eq(schema.mailAgentPolicies.accountId, teamBox));
    await moveConnectionToTeam(f.db, f.owner.id, f.org.id, mine.id);
    expect(await liveMailboxes(f)).toEqual([expect.objectContaining({ id: box!.id, ownerKey: "" })]);
    await expectEveryGmailSignInHasItsMailbox(f);
  });

  test("the team's mailbox stays with its agents when who signed it in leaves, and who manages connectors gives access", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const bia = await addMember(f.db, f.org.id, "admin", "Bia");
    const team = await signInAs(f, http, bia.id, ["gmail"]);
    const [box] = await liveMailboxes(f);
    expect(box).toMatchObject({ connectorConnectionId: team.id, ownerKey: "", createdByUserId: bia.id });
    // The team's, whoever signed it in: its view names no person.
    expect(mailboxChoiceOwner(await listMailAccounts(f.db, f.owner.id, f.org.id), box!.id)).toBeNull();
    await setAgentMail(f.db, bia.id, f.org.id, f.agent.id, box!.id, {
      level: "read",
      canDelete: false,
      policy: POLICY,
    });

    await removeMember(f.db, f.owner.id, f.org.id, bia.id);
    expect((await liveMailboxes(f)).map((b) => b.id)).toEqual([box!.id]);
    expect((await grantsOn(f, box!.id)).length).toBeGreaterThan(0);
    // Who manages connectors gives it to agents; a plain member can't.
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, box!.id, {
      level: "read_write",
      canDelete: false,
      policy: POLICY,
    });
    const leo = await addMember(f.db, f.org.id, "member", "Leo");
    await expect(
      setAgentMail(f.db, leo.id, f.org.id, f.agent.id, box!.id, {
        level: "read_write",
        canDelete: true,
        policy: POLICY,
      }),
    ).rejects.toMatchObject({ code: "mail.owner_only", params: { ownerUserId: "", ownerName: "" } });
  });

  test("deleting the account of who signed the team's Google in leaves its mailbox and its agents", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const bia = await addMember(f.db, f.org.id, "admin", "Bia");
    await signInAs(f, http, bia.id, ["gmail"]);
    const [box] = await liveMailboxes(f);
    await setAgentMail(f.db, bia.id, f.org.id, f.agent.id, box!.id, {
      level: "read",
      canDelete: false,
      policy: POLICY,
    });
    await deleteAccount(f.db, bia.id);
    expect((await liveMailboxes(f)).map((b) => b.id)).toEqual([box!.id]);
    expect((await grantsOn(f, box!.id)).length).toBeGreaterThan(0);
    await setAgentMail(f.db, f.owner.id, f.org.id, f.agent.id, box!.id, {
      level: "read_write",
      canDelete: false,
      policy: POLICY,
    });
  });

  test("only whose a Composio mailbox is signs it in again: anyone else is refused before Composio is touched", async () => {
    const m = await mailSetup();
    f = m.f;
    const mia = await addMember(f.db, f.org.id, "member", "Mia");
    const bia = await addMember(f.db, f.org.id, "member", "Bia");
    const { accountId, connectedAccountId } = await composioAs(m, mia.id);
    await f.db
      .update(schema.mailAccounts)
      .set({ status: "needs_reconnect" })
      .where(eq(schema.mailAccounts.id, accountId));
    // A plain member, and an admin too: someone else's mailbox is not theirs to sign in.
    for (const actor of [bia.id, f.owner.id]) {
      await expect(
        startComposioConnect(m.deps, actor, f.org.id, { provider: "gmail", accountId }),
      ).rejects.toMatchObject({ code: "mail.account_not_found" });
    }
    expect(m.composio.state.deletedAccounts).not.toContain(connectedAccountId);
    // Mia herself reconnects.
    const again = await startComposioConnect(m.deps, mia.id, f.org.id, { provider: "gmail", accountId });
    expect(again.accountId).toBe(accountId);
  });

  test("an IMAP mailbox's new password is only its person's to give", async () => {
    const m = await mailSetup();
    f = m.f;
    const mia = await addMember(f.db, f.org.id, "member", "Mia");
    const made = await createImapAccount(m.deps, mia.id, f.org.id, {
      preset: "icloud",
      address: "mia@icloud.com",
      password: "app-pass-1234",
    });
    if (!made.ok) throw new Error("imap account");
    const accountId = made.account.id;
    // An admin manages it (renames it), but signs it in with no password of theirs.
    await updateMailAccount(m.deps, f.owner.id, f.org.id, accountId, { label: "Mia" });
    await expect(
      updateMailAccount(m.deps, f.owner.id, f.org.id, accountId, { password: "another-pass-1234" }),
    ).rejects.toMatchObject({ code: "mail.account_not_found" });
    expect((await updateMailAccount(m.deps, mia.id, f.org.id, accountId, { password: "another-pass-1234" })).ok).toBe(
      true,
    );
  });

  test("a person's own mailboxes go with them when they leave or delete their account: none stays with nobody's", async () => {
    const m = await mailSetup();
    f = m.f;
    const mia = await addMember(f.db, f.org.id, "member", "Mia");
    const leo = await addMember(f.db, f.org.id, "member", "Leo");
    const miaBox = await composioAs(m, mia.id, "mia@acme.com");
    const leoBox = await composioAs(m, leo.id, "leo@acme.com");
    await setAgentMail(f.db, mia.id, f.org.id, f.agent.id, miaBox.accountId, {
      level: "read",
      canDelete: false,
      policy: POLICY,
    });

    await deleteAccount(f.db, mia.id);
    await removeMember(f.db, f.owner.id, f.org.id, leo.id);
    const live = (await liveMailboxes(f)).map((b) => b.id);
    expect(live).not.toContain(miaBox.accountId);
    expect(live).not.toContain(leoBox.accountId);
    expect(await grantsOn(f, miaBox.accountId)).toHaveLength(0);
    // Nobody is shown a mailbox of no one's, nor offered "Mudar para Google" on it.
    expect((await listMailAccounts(f.db, f.owner.id, f.org.id, { others: true })).map((a) => a.id)).toEqual([]);
    // Composio forgets their sign-ins once it commits.
    const forget = await f.db
      .select({ payload: schema.outbox.payload })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "connector.forget_accounts"));
    expect(forget.flatMap((j) => (j.payload as { accountIds: string[] }).accountIds)).toEqual(
      expect.arrayContaining([miaBox.connectedAccountId, leoBox.connectedAccountId]),
    );
  });

  test("a Google sign-in brought from another workspace with Gmail has its mailbox there", async () => {
    const m = await mailSetup();
    f = m.f;
    const { http, state } = googleMock();
    state.granted = `${IDENTITY} ${FULL_GMAIL}`;
    const team = await signInAs(f, http, f.owner.id, ["gmail"]);
    const { organization: second } = await createOrganization(f.db, f.owner.id, { name: "Second" });
    const out = await carryOver(
      { connectors: depsOf(f, http), skills: () => ({ db: f.db, blobs: f.artifactDeps.blobs }) },
      f.owner.id,
      second.id,
      { connectionIds: [team.id] },
    );
    const copy = out.connections[0];
    expect(copy).toBeTruthy();
    const boxes = await f.db
      .select()
      .from(schema.mailAccounts)
      .where(and(eq(schema.mailAccounts.orgId, second.id), isNull(schema.mailAccounts.revokedAt)));
    expect(boxes).toEqual([
      expect.objectContaining({
        via: "google",
        address: "ana@acme.com",
        ownerKey: "",
        connectorConnectionId: copy!.id,
      }),
    ]);
  });
});

/** Whose a listed mailbox says it is (`ownerUserId`); undefined when it isn't listed. */
function mailboxChoiceOwner(list: { id: string; ownerUserId: string | null }[], id: string) {
  return list.find((a) => a.id === id)?.ownerUserId;
}

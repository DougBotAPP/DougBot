import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  bundlesForAccess,
  GOOGLE_SCOPES,
  googleBundlesCover,
  grantedGoogleBundles,
  initialGoogleBundles,
  offeredGoogleBundles,
  toggleGoogleBundle,
} from "@dougbot/ui/google-bundles";
import {
  type ConnectorDeps,
  completeOAuth,
  connectionView,
  createConnectionRequestToolSource,
  createNativeConnectorToolSource,
  createToolGateway,
  drainOutbox,
  getAgentAccess,
  type OAuthApps,
  postPersonMessage,
  startOAuth,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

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

const askedScopes = (authorizeUrl: string) => (new URL(authorizeUrl).searchParams.get("scope") ?? "").split(" ");

async function signIn(fx: Fixture, http: typeof fetch, bundles?: string[]) {
  const deps = depsOf(fx, http);
  const started = await startOAuth(deps, fx.owner.id, fx.org.id, "google-workspace", {
    returnTo: "/settings/connectors",
    ...(bundles ? { bundles } : {}),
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

    // Google adds Gmail to what the sign-in had: the same run goes on.
    state.granted = `${IDENTITY} ${GOOGLE_SCOPES.calendarRead} ${GOOGLE_SCOPES.gmailRead}`;
    const widened = await signIn(f, http, ["gmail_read"]);
    expect(askedScopes(widened.started.authorizeUrl)).not.toContain(GOOGLE_SCOPES.calendarRead);
    await drainOutbox(f.db, f.handlers);
    expect((await f.db.select().from(schema.connectionRequests))[0]?.state).toBe("connected");
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run!.id));
    expect(after?.status).toBe("done");
    expect(connectionView(widened.connection, OAUTH_APPS).grantedBundles).toEqual(["calendar_read", "gmail_read"]);
  });
});

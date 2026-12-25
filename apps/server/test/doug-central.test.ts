import { afterEach, expect, test } from "bun:test";
import type { DougCentralOverview } from "@dougbot/client/lib/doug-central";
import { schema, sql } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/** Doug Central over HTTP (docs/adr/doug-0212-doug-central.md): the person's own, each workspace on its own. */

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

async function workspace(b: ReturnType<typeof browser>, name: string) {
  const res = await b("/api/app/organizations", { json: { name, finished: true } });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { organization: { id: string } }).organization.id;
}

const errorCode = async (res: Response) => ((await res.json()) as { error?: { code?: string } }).error?.code;

test("signed in only, CSRF-checked, validated, and each workspace answers for itself", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const anonymous = browser(t);
  expect((await anonymous("/api/app/doug-central")).status).toBe(401);
  expect((await anonymous("/api/app/doug-central/dispatch", { json: { orgIds: [], body: "oi" } })).status).toBe(401);

  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  const a = await workspace(ana, "Padaria Aurora");
  // Her second workspace is Bruno's, which she joins as a member.
  const bruno = browser(t);
  await signUp(bruno, "bruno@example.com");
  const b = await workspace(bruno, "Oficina Norte");
  await joinByInvitation(t, bruno, b, "ana@example.com", { as: ana });

  const me = (await (await ana("/api/app/me")).json()) as { dougCentral: Record<string, boolean> };
  expect(me.dougCentral).toEqual({ enabled: false, offerDismissed: false, startHere: false, shouldOffer: true });

  const first = await ana("/api/app/doug-central");
  expect(first.status).toBe(200);
  const overview = (await first.json()) as {
    workspaces: { orgId: string; name: string; color: string; canTalk: boolean; doug: { agentId: string } | null }[];
    decisions: unknown[];
    prefs: { shouldOffer: boolean };
  };
  expect(overview.workspaces.map((w) => [w.name, w.color, w.canTalk])).toEqual([
    ["Padaria Aurora", "green", true],
    ["Oficina Norte", "pink", true],
  ]);
  expect(overview.workspaces.every((w) => w.doug)).toBe(true);
  expect(overview.decisions).toEqual([]);

  // A change from another site is refused before any route reads it.
  expect(
    (await ana("/api/app/doug-central/prefs", { method: "PUT", json: { enabled: true }, origin: null })).status,
  ).toBe(403);
  expect(
    (
      await ana("/api/app/doug-central/prefs", {
        method: "PUT",
        json: { enabled: true },
        origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  const on = await ana("/api/app/doug-central/prefs", { method: "PUT", json: { enabled: true, startHere: true } });
  expect(on.status).toBe(200);
  expect(await on.json()).toEqual({ enabled: true, offerDismissed: false, startHere: true });
  expect(((await (await ana("/api/app/me")).json()) as typeof me).dougCentral).toEqual({
    enabled: true,
    offerDismissed: false,
    startHere: true,
    shouldOffer: false,
  });

  // Zod checks every body.
  expect((await ana("/api/app/doug-central/dispatch", { json: { orgIds: ["nope"], body: "oi" } })).status).toBe(400);
  expect((await ana("/api/app/doug-central/dispatch", { json: { orgIds: [], body: "oi" } })).status).toBe(400);
  expect((await ana("/api/app/doug-central/dispatch", { json: { orgIds: [a], body: "x".repeat(8001) } })).status).toBe(
    400,
  );
  expect((await ana(`/api/app/doug-central/colors/${a}`, { method: "PUT", json: { color: "red" } })).status).toBe(400);

  // A workspace that refuses fails alone: one result per workspace, in the order asked.
  const stranger = browser(t);
  await signUp(stranger, "carla@example.com");
  const theirs = await workspace(stranger, "Estúdio Lume");
  const sent = await ana("/api/app/doug-central/dispatch", {
    json: { orgIds: [a, theirs, b], body: "Bom dia! Como estamos?", clientId: "manha-1" },
  });
  expect(sent.status).toBe(200);
  const { results } = (await sent.json()) as { results: { orgId: string; ok: boolean; code?: string }[] };
  expect(results.map((r) => [r.orgId, r.ok, r.code])).toEqual([
    [a, true, undefined],
    [theirs, false, "doug_central.not_member"],
    [b, true, undefined],
  ]);
  // The stranger's workspace saw nothing, and its owner's Doug Central shows only theirs.
  const strangerView = (await (await stranger("/api/app/doug-central")).json()) as typeof overview;
  expect(strangerView.workspaces.map((w) => w.orgId)).toEqual([theirs]);

  // Someone in one of her workspaces sees only theirs.
  const bia = await joinByInvitation(t, ana, a, "bia@example.com");
  const biaView = (await (await bia("/api/app/doug-central")).json()) as typeof overview;
  expect(biaView.workspaces.map((w) => w.orgId)).toEqual([a]);

  const route = await ana("/api/app/doug-central/route", { json: { text: "Na Oficina Norte, como está a entrega?" } });
  expect(route.status).toBe(200);
  expect(await route.json()).toMatchObject({ mode: "one", orgIds: [b] });

  // No voice on this server: the round is text, its audio a 404 the apps read as "show the text".
  const briefing = (await (await ana("/api/app/doug-central/briefing")).json()) as {
    audioAvailable: boolean;
    chapters: { orgId: string; text: string; audio: boolean }[];
  };
  expect(briefing.audioAvailable).toBe(false);
  expect(briefing.chapters.map((c) => c.orgId)).toEqual([a, b]);
  const audio = await ana(`/api/app/doug-central/briefing/${a}/audio`);
  expect(audio.status).toBe(404);
  expect(await errorCode(audio)).toBe("doug_central.audio_unavailable");

  const activity = await ana("/api/app/doug-central/activity");
  expect(activity.status).toBe(200);

  // Colors: hers alone, a workspace of someone else's is no one of hers.
  const blue = await ana(`/api/app/doug-central/colors/${a}`, { method: "PUT", json: { color: "blue" } });
  expect(await blue.json()).toEqual({ color: "blue" });
  const again = (await (await ana("/api/app/doug-central")).json()) as typeof overview;
  expect(again.workspaces.find((w) => w.orgId === a)?.color).toBe("blue");
  const notHers = await ana(`/api/app/doug-central/colors/${theirs}`, { method: "DELETE" });
  expect(notHers.status).toBe(404);
  expect(await errorCode(notHers)).toBe("doug_central.not_member");

  // A client's change on the Portal is answered there, never decided from here.
  const portal = await ana("/api/app/doug-central/decisions/decide", {
    json: { orgId: a, kind: "portal", targetId: "cliente/post", decision: "approve" },
  });
  expect(portal.status).toBe(400);
  expect(await errorCode(portal)).toBe("doug_central.portal_not_decided");
  const gone = await ana("/api/app/doug-central/decisions/delegate", {
    json: { items: [{ orgId: a, kind: "approval", targetId: crypto.randomUUID() }] },
  });
  expect(gone.status).toBe(200);
  expect(((await gone.json()) as { results: { code: string }[] }).results[0]?.code).toBe(
    "doug_central.decision_not_found",
  );

  // In the API's description.
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, object> };
  for (const path of [
    "/app/doug-central",
    "/app/doug-central/activity",
    "/app/doug-central/briefing",
    "/app/doug-central/briefing/{orgId}/audio",
    "/app/doug-central/route",
    "/app/doug-central/dispatch",
    "/app/doug-central/decisions/decide",
    "/app/doug-central/decisions/delegate",
    "/app/doug-central/prefs",
    "/app/doug-central/colors/{orgId}",
  ])
    expect(Object.keys(doc.paths)).toContain(path);
});

test("the overview keeps personal follow-ups in their workspace and separate from decisions", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  const { user } = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const orgId = await workspace(ana, "Oficina Norte");
  const other = await workspace(ana, "Padaria Aurora");
  expect(other).not.toBe(orgId);
  const bia = await joinByInvitation(t, ana, orgId, "bia@example.com");
  const overview = async (account: typeof ana) => {
    const response = await account("/api/app/doug-central");
    expect(response.status).toBe(200);
    return (await response.json()) as DougCentralOverview;
  };
  const agentId = (await overview(ana)).workspaces.find((w) => w.orgId === orgId)?.doug?.agentId;
  if (!agentId) throw new Error("Missing Doug");
  const sent = await ana("/api/app/doug-central/dispatch", { json: { orgIds: [orgId], body: "Bom dia!" } });
  const { results } = (await sent.json()) as { results: { channelId: string; messageId: string }[] };
  const dm = results[0];
  if (!dm?.channelId) throw new Error("Missing DM");
  const [routine] = await t.db
    .insert(schema.routines)
    .values({
      orgId,
      agentId,
      name: "Ronda",
      prompt: "Check deadlines",
      target: { type: "dm" },
      triggerType: "schedule",
    })
    .returning();
  if (!routine) throw new Error("Missing routine");
  for (const status of ["open", "digest", "paused", "snoozed", "resolved", "dismissed"]) {
    await t.db.execute(sql`insert into proactive_initiatives
        (org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, message_id, body, status, source)
        values (${orgId}, ${user.id}, ${agentId}, ${routine.id}, gen_random_uuid(), ${status}, 'deadlines',
          ${dm.channelId}, ${status === "open" ? dm.messageId : null}, ${`personal ${status}`}, ${status}, 'tasks')`);
  }
  const view = await overview(ana);
  expect(view.decisions).toEqual([]);
  const items = view.workspaces.find((w) => w.orgId === orgId)?.initiatives ?? [];
  expect(items.map((item) => item.status).sort()).toEqual(["digest", "open"]);
  const item = items.find((item) => item.status === "open");
  expect(item).toMatchObject({ agentId, text: "personal open", channelId: dm.channelId, messageId: dm.messageId });
  expect(item).not.toHaveProperty("source");
  expect(view.workspaces.find((w) => w.orgId === other)?.initiatives).toEqual([]);
  expect((await overview(bia)).workspaces[0]?.initiatives).toEqual([]);
  const act = (who: typeof ana, org: string) =>
    who(`/api/app/organizations/${org}/me/proactivity/actions`, { json: { id: item?.id, action: "resolve" } });
  expect((await act(bia, orgId)).status).toBe(404);
  expect((await act(ana, other)).status).toBe(404);
  expect((await act(ana, orgId)).status).toBe(200);
  expect((await overview(ana)).workspaces.flatMap((w) => w.initiatives?.map((i) => i.status) ?? [])).toEqual([
    "digest",
  ]);
  await t.db.execute(
    sql`delete from channel_members where org_id=${orgId} and channel_id=${dm.channelId} and user_id=${user.id}`,
  );
  expect((await overview(ana)).workspaces.find((w) => w.orgId === orgId)?.initiatives).toEqual([]);
});

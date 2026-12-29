import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["ok"] }), env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

type Me = { organizations: { id: string; chatPrefs?: Record<string, string | boolean | string[]> }[] };

test("how conversations look: only what the person chose, each person's own, merged key by key", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const prefsOf = async (b: typeof owner) =>
    ((await (await b("/api/app/me")).json()) as Me).organizations.find((o) => o.id === orgId)?.chatPrefs;
  const put = (b: typeof owner, json: Record<string, string | boolean>) =>
    b(`/api/app/organizations/${orgId}/me/chat`, { method: "PUT", json });

  expect(await prefsOf(owner)).toEqual({});

  const first = await put(owner, { dmStyle: "compact" });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ dmStyle: "compact" });
  expect(await (await put(owner, { channelTone: "strong", openAt: "read" })).json()).toEqual({
    dmStyle: "compact",
    channelTone: "strong",
    openAt: "read",
  });
  expect(await prefsOf(owner)).toEqual({ dmStyle: "compact", channelTone: "strong", openAt: "read" });

  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  expect(await prefsOf(member)).toEqual({});

  expect((await put(owner, { dmStyle: "wide" })).status).toBe(400);
  expect(await prefsOf(owner)).toEqual({ dmStyle: "compact", channelTone: "strong", openAt: "read" });

  // Tamanho do texto: one of the steps, kept beside the looks, each person's own.
  expect((await put(owner, { textSize: "huge" })).status).toBe(400);
  expect(await (await put(owner, { textSize: "xl" })).json()).toEqual({
    dmStyle: "compact",
    channelTone: "strong",
    openAt: "read",
    textSize: "xl",
  });
  expect((await prefsOf(owner))?.textSize).toBe("xl");
  expect(await prefsOf(member)).toEqual({});

  // Full messages is a boolean, saved per person and merged with the other choices.
  expect((await put(owner, { fullMessages: "true" })).status).toBe(400);
  expect((await put(owner, { fullMessages: true })).status).toBe(200);
  expect((await prefsOf(owner))?.fullMessages).toBe(true);
  expect((await prefsOf(owner))?.textSize).toBe("xl");
  expect(await prefsOf(member)).toEqual({});
  expect((await put(owner, { fullMessages: false })).status).toBe(200);
  expect((await prefsOf(owner))?.fullMessages).toBe(false);

  // "Mostrar opções avançadas" (docs/adr/doug-0045-simple-mode.md): unset is simple mode, a boolean each person's own.
  expect((await prefsOf(owner))?.advanced).toBeUndefined();
  expect((await put(owner, { advanced: "yes" })).status).toBe(400);
  expect((await put(owner, { advanced: true })).status).toBe(200);
  expect((await prefsOf(owner))?.advanced).toBe(true);
  expect((await prefsOf(owner))?.textSize).toBe("xl");
  expect(await prefsOf(member)).toEqual({});

  // The visual preference is independent of Dev mode and available without workspace configuration rights.
  expect((await put(member, { simpleMode: "true" })).status).toBe(400);
  expect(await (await put(member, { simpleMode: true })).json()).toEqual({ simpleMode: true });
  expect(await prefsOf(member)).toEqual({ simpleMode: true });
  expect((await prefsOf(owner))?.simpleMode).toBeUndefined();
  await put(owner, { simpleMode: true });
  expect(await prefsOf(owner)).toMatchObject({ simpleMode: true, advanced: true, textSize: "xl" });
  await put(owner, { simpleMode: false });
  expect(await prefsOf(owner)).toMatchObject({ simpleMode: false, advanced: true, textSize: "xl" });
  expect(await prefsOf(member)).toEqual({ simpleMode: true });

  expect((await put(member, { accent: "#00ff00" })).status).toBe(400);
  expect((await put(member, { palette: "unlisted" })).status).toBe(400);
  for (const [accent, palette] of [
    ["blue", "ocean"],
    ["amber", "forest"],
    ["coral", "plum"],
    ["mint", "sand"],
  ] as const) {
    expect((await put(member, { accent, palette })).status).toBe(200);
    expect(await prefsOf(member)).toEqual({ simpleMode: true, accent, palette });
  }
  expect((await put(member, { accent: "violet", palette: "sand" })).status).toBe(200);
  expect(await prefsOf(member)).toEqual({ simpleMode: true, accent: "violet", palette: "sand" });
  expect((await prefsOf(owner))?.accent).toBeUndefined();
  await put(member, { accent: "default" });
  expect(await prefsOf(member)).toEqual({ simpleMode: true, accent: "default", palette: "sand" });

  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");
  expect((await put(stranger, { dmStyle: "left" })).status).toBe(403);
});

test("where the unread starts is in the channel list, and reading moves it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  type Channels = { channels: { id: string; lastReadAt: string | null }[] };
  const list = async () =>
    ((await (await owner(`/api/app/organizations/${orgId}/channels`)).json()) as Channels).channels;
  const before = (await list())[0];
  if (!before?.lastReadAt) throw new Error("no read position");
  await Bun.sleep(5);
  const read = await owner(`/api/app/organizations/${orgId}/channels/${before.id}/read`, { method: "POST", json: {} });
  expect(read.status).toBe(204);
  const after = (await list()).find((c) => c.id === before.id);
  expect(Date.parse(after?.lastReadAt ?? "")).toBeGreaterThan(Date.parse(before.lastReadAt));
});

test("resetting a group title is idempotent and only affects that member's title", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const put = async (b: typeof owner, json: object) => {
    const res = await b(`/api/app/organizations/${orgId}/me/chat`, { method: "PUT", json });
    expect(res.status).toBe(200);
    return res.json();
  };
  await put(owner, { groupsName: "Clientes" });
  for (const simpleMode of [false, true])
    for (const groupsName of ["", " \t ", "\u00a0"]) {
      const rest = { simpleMode, homeWidgets: simpleMode ? [] : ["tasks", "working"] };
      await put(member, { ...rest, groupsName: "Projetos" });
      for (let i = 0; i < 2; i++) expect(await put(member, { groupsName })).toEqual(rest);
      const me = (await (await member("/api/app/me")).json()) as Me;
      expect(me.organizations.find((o) => o.id === orgId)?.chatPrefs).toEqual(rest);
      expect(await put(owner, {})).toEqual({ groupsName: "Clientes" });
    }
});

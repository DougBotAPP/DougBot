import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createHomeWidgetToolSource } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

test("agent tools: list, create from template, refuse the sixth, change spec, refresh data with size guard", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", HOME_WIDGETS: "true" } });
  const owner = browser(t);
  await signUp(owner, "tools@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const ctx = {
    db: t.db,
    orgId,
    agentId,
    runId: "00000000-0000-4000-8000-000000000001",
    channelId,
    threadRootId: "",
    triggerMessageId: "",
  };
  const source = createHomeWidgetToolSource({ db: t.db });
  const tools = await source.tools(ctx);
  const byName = new Map(tools.map((entry) => [entry.name, entry]));
  expect([...byName.keys()].sort()).toEqual([
    "change_home_widget",
    "create_home_widget",
    "list_home_widgets",
    "update_home_widget",
  ]);
  const tool = (name: string) => {
    const found = byName.get(name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };

  const empty = await tool("list_home_widgets").execute({}, ctx);
  expect(empty.content).toContain("ainda não tem Douggy Widgets");

  const created = await tool("create_home_widget").execute({ template: "placar" }, ctx);
  expect(created.isError).toBeUndefined();
  if (!created.data) throw new Error("missing created widget data");
  const widgetId = String((created.data.widget as { id: string }).id);
  expect(created.content).toContain("Placar do jogo");

  for (let i = 0; i < 4; i++) {
    const res = await tool("create_home_widget").execute({ template: "agua" }, ctx);
    expect(res.isError).toBeUndefined();
  }
  const sixth = await tool("create_home_widget").execute({ template: "contagem" }, ctx);
  expect(sixth.isError).toBe(true);
  expect(sixth.content).toContain("Limite de 5");

  const changed = await tool("change_home_widget").execute(
    {
      widget_id: widgetId,
      spec: {
        version: 1,
        title: "Placar do time",
        accent: "lime",
        platforms: ["ios", "android", "web"],
        kind: "local",
        stateSchema: { wins: { type: "counter", initial: 0, min: 0, max: 99 } },
        actions: {},
        blocks: [{ id: "b1", type: "text", style: "title", text: "Placar do time" }],
      },
      note: "Nome do time",
    },
    ctx,
  );
  expect(changed.isError).toBeUndefined();
  expect(changed.content).toContain("versão 2");
  if (!changed.data) throw new Error("missing changed widget data");
  expect((changed.data.widget as { title: string }).title).toBe("Placar do time");

  const invalid = await tool("change_home_widget").execute(
    { widget_id: widgetId, spec: { version: 1, title: "", stateSchema: {}, actions: {}, blocks: [] } },
    ctx,
  );
  expect(invalid.isError).toBe(true);
  expect(invalid.content).toContain("Invalid widget spec");

  const refreshed = await tool("update_home_widget").execute(
    { widget_id: widgetId, data: { note: "ok" }, summary: "Atualizado" },
    ctx,
  );
  expect(refreshed.isError).toBeUndefined();
  expect(refreshed.content).toContain("Widget atualizado");
  const tooBig = await tool("update_home_widget").execute(
    { widget_id: widgetId, data: { pad: "x".repeat(40_000) } },
    ctx,
  );
  expect(tooBig.isError).toBe(true);
  expect(tooBig.content).toContain("32 KiB");

  const background = await tool("change_home_widget").execute(
    { widget_id: widgetId, title: "Outro" },
    { ...ctx, background: true },
  );
  expect(background.isError).toBe(true);
  expect(background.content).toContain("rotina de fundo");
});

test("skin agent keeps every valid accent (violet and all others) through tool result, view, API and snapshot; legacy amber stays amber", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", HOME_WIDGETS: "true" } });
  const owner = browser(t);
  await signUp(owner, "accent@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const ctx = {
    db: t.db,
    orgId,
    agentId,
    runId: "00000000-0000-4000-8000-000000000003",
    channelId,
    threadRootId: "",
    triggerMessageId: "",
  };
  const source = createHomeWidgetToolSource({ db: t.db });
  const tools = await source.tools(ctx);
  const byName = new Map(tools.map((entry) => [entry.name, entry]));
  const call = (name: string, input: Record<string, unknown>) => {
    const found = byName.get(name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found.execute(input, ctx);
  };
  const specFor = (accent: string, title: string) => ({
    version: 1,
    title,
    accent,
    skin: "agent",
    platforms: ["ios", "android", "web"],
    kind: "local",
    stateSchema: {},
    actions: {},
    blocks: [{ id: "b1", type: "text", style: "title", text: title }],
  });

  // The exact bug measured on Windows 0.8.53: skin=agent + accent=violet was shown as blue.
  const created = await call("create_home_widget", {
    template: "placar",
    title: "Cor do time",
  });
  expect(created.isError).toBeUndefined();
  const widgetId = String((created.data as { widget: { id: string } }).widget.id);
  const changed = await call("change_home_widget", {
    widget_id: widgetId,
    spec: specFor("violet", "Cor do time"),
  });
  expect(changed.isError).toBeUndefined();
  const changedView = (changed.data as { widget: { specRev: number; spec: { accent?: string; skin?: string } } })
    .widget;
  expect(changedView.specRev).toBe(2);
  expect(changedView.spec.skin).toBe("agent");
  expect(changedView.spec.accent).toBe("violet");
  const apiView = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${widgetId}`)).json()) as {
    widget: { spec: { accent?: string; skin?: string } };
  };
  expect(apiView.widget.spec.skin).toBe("agent");
  expect(apiView.widget.spec.accent).toBe("violet");
  const snap = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${widgetId}/snapshot`)).json()) as {
    spec: { accent?: string; skin?: string };
  };
  expect(snap.spec.skin).toBe("agent");
  expect(snap.spec.accent).toBe("violet");
  const listed = await call("list_home_widgets", {});
  const listedWidget = (
    listed.data as { widgets: Array<{ id: string; spec: { accent?: string; skin?: string } }> }
  ).widgets.find((w) => w.id === widgetId);
  expect(listedWidget?.spec.skin).toBe("agent");
  expect(listedWidget?.spec.accent).toBe("violet");

  // Every other valid accent also survives skin=agent, and blue still works.
  for (const accent of ["lime", "blue", "green", "teal", "amber", "pink", "orange", "red", "ink", "paper"]) {
    const patched = await call("change_home_widget", {
      widget_id: widgetId,
      spec: specFor(accent, "Cor do time"),
    });
    expect(patched.isError).toBeUndefined();
    const view = (patched.data as { widget: { spec: { accent?: string; skin?: string } } }).widget;
    expect(view.spec.skin).toBe("agent");
    expect(view.spec.accent).toBe(accent);
    const read = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${widgetId}`)).json()) as {
      widget: { spec: { accent?: string } };
    };
    expect(read.widget.spec.accent).toBe(accent);
  }

  // A legacy example row stored as skin=agent/accent=amber reads as amber, never silently forced to blue.
  const legacy = await call("create_home_widget", {
    spec: specFor("amber", "Legado âmbar"),
  });
  expect(legacy.isError).toBeUndefined();
  const legacyId = String((legacy.data as { widget: { id: string } }).widget.id);
  await t.db.update(schema.homeWidgets).set({ example: true }).where(eq(schema.homeWidgets.id, legacyId));
  const legacyRead = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${legacyId}`)).json()) as {
    widget: { spec: { accent?: string; skin?: string }; example: boolean };
  };
  expect(legacyRead.widget.example).toBe(true);
  expect(legacyRead.widget.spec.skin).toBe("agent");
  expect(legacyRead.widget.spec.accent).toBe("amber");
  const legacySnap = (await (
    await owner(`/api/app/organizations/${orgId}/home-widgets/${legacyId}/snapshot`)
  ).json()) as {
    spec: { accent?: string; skin?: string };
  };
  expect(legacySnap.spec.skin).toBe("agent");
  expect(legacySnap.spec.accent).toBe("amber");
});

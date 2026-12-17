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
  // Tool descriptions teach the agent the visual/animation fields and which tool to use for them.
  expect(tool("create_home_widget").description).toContain("animation");
  expect(tool("create_home_widget").description).toContain("pulse");
  expect(tool("create_home_widget").description).toContain("HOME_WIDGET_ICONS");
  expect(tool("change_home_widget").description).toContain("patch");
  expect(tool("change_home_widget").description).toContain("animation");
  expect(tool("change_home_widget").description).toContain("pulsar=pulse");
  expect(tool("update_home_widget").description).toContain("animation/effects");
  expect(tool("update_home_widget").description).toContain("change_home_widget");

  const empty = await tool("list_home_widgets").execute({}, ctx);
  expect(empty.content).toContain("ainda não tem Douggy Widgets");

  const created = await tool("create_home_widget").execute({ template: "placar", density: "detailed" }, ctx);
  expect(created.isError).toBeUndefined();
  if (!created.data) throw new Error("missing created widget data");
  const widgetId = String((created.data.widget as { id: string }).id);
  expect((created.data.widget as { spec?: { density?: string }; example?: boolean }).spec?.density).toBe("detailed");
  expect((created.data.widget as { example?: boolean }).example).toBe(false);
  expect((created.data.widget as { spec?: { example?: boolean } }).spec?.example).toBeUndefined();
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

test("agent can set visual style and animation through patch and create, preserving state and data", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", HOME_WIDGETS: "true" } });
  const owner = browser(t);
  await signUp(owner, "animated@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const ctx = {
    db: t.db,
    orgId,
    agentId,
    runId: "00000000-0000-4000-8000-000000000002",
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

  const created = await call("create_home_widget", {
    title: "Treino",
    spec: {
      version: 1,
      title: "Treino",
      icon: "dumbbell",
      accent: "violet",
      skin: "neon",
      visual: { surface: "solid", radius: "round", pattern: "dots", align: "center" },
      animation: { preset: "pulse", speed: "slow" },
      stateSchema: { feitos: { type: "counter", initial: 0, min: 0, max: 99 } },
      actions: { add: { kind: "state", ops: [{ op: "inc", path: "feitos", by: 1 }] } },
      blocks: [
        { id: "t", type: "text", style: "display", text: "Treino", align: "center", tone: "accent" },
        { id: "n", type: "number", label: "Feitos", bind: "feitos", align: "center" },
      ],
    },
  });
  expect(created.isError).toBeUndefined();
  const widget = (created.data as { widget: { id: string; spec: Record<string, unknown> } }).widget;
  expect(widget.spec.animation).toEqual({ preset: "pulse", speed: "slow" });
  expect(widget.spec.visual).toEqual({ surface: "solid", radius: "round", pattern: "dots", align: "center" });
  expect(widget.spec.icon).toBe("dumbbell");

  // Produce real state and data.
  const stateRes = await owner(`/api/app/organizations/${orgId}/home-widgets/${widget.id}/state`, {
    json: { ops: [{ opId: "op-a", path: "feitos", op: "inc", by: 3 }] },
  });
  expect(stateRes.status).toBe(200);
  const refreshed = await call("update_home_widget", {
    widget_id: widget.id,
    data: { treino: "força", series: 4 },
    summary: "Dados do treino",
  });
  expect(refreshed.isError).toBeUndefined();

  // Patch only the visual/animation aspects: layout, blocks, state schema and data stay.
  const patched = await call("change_home_widget", {
    widget_id: widget.id,
    patch: {
      title: "Treino novo",
      icon: "fire",
      accent: "orange",
      skin: "sunset",
      visual: { pattern: "glow", radius: "sharp" },
      animation: { speed: "fast" },
      blocks: [
        { id: "t", type: "text", style: "title", text: "Treino novo", align: "center", tone: "accent" },
        { id: "n", type: "number", label: "Feitos", bind: "feitos", align: "center" },
      ],
    },
    note: "Mais vibrante e rápida",
  });
  expect(patched.isError).toBeUndefined();
  if (!patched.data) throw new Error("missing patched widget data");
  const view = (
    patched.data as {
      widget: {
        title: string;
        specRev: number;
        spec: Record<string, unknown>;
        state: Record<string, unknown>;
        data: Record<string, unknown>;
      };
    }
  ).widget;
  expect(view.title).toBe("Treino novo");
  expect(view.specRev).toBe(2);
  expect(view.spec.icon).toBe("fire");
  expect(view.spec.accent).toBe("orange");
  expect(view.spec.skin).toBe("sunset");
  expect(view.spec.visual).toEqual({ surface: "solid", radius: "sharp", pattern: "glow", align: "center" });
  // Nested animation patch keeps the previous preset and changes speed.
  expect(view.spec.animation).toEqual({ preset: "pulse", speed: "fast" });
  expect(view.state.feitos).toBe(3);
  expect(view.data).toEqual({ treino: "força", series: 4 });

  // Invalid preset is refused without bumping the revision or touching state.
  const bad = await call("change_home_widget", {
    widget_id: widget.id,
    patch: { animation: { preset: "explodir" } },
  });
  expect(bad.isError).toBe(true);
  expect(bad.content).toContain("Invalid widget spec");
  const afterBad = await call("list_home_widgets", {});
  const listed = (
    afterBad.data as { widgets: Array<{ id: string; specRev: number; state: Record<string, unknown> }> }
  ).widgets.find((w) => w.id === widget.id);
  expect(listed?.specRev).toBe(2);
  expect(listed?.state.feitos).toBe(3);

  const conflict = await call("change_home_widget", {
    widget_id: widget.id,
    patch: { icon: "star" },
    spec: widget.spec,
  });
  expect(conflict.isError).toBe(true);
  expect(conflict.content).toContain("spec ou patch");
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
  const created = await call("create_home_widget", { template: "placar", title: "Cor do time", density: "detailed" });
  expect(created.isError).toBeUndefined();
  const widgetId = String((created.data as { widget: { id: string } }).widget.id);
  // The exact bug measured on Windows 0.8.53: skin=agent + accent=violet was shown as blue.
  const changed = await call("change_home_widget", {
    widget_id: widgetId,
    patch: { accent: "violet", skin: "agent", animation: { speed: "normal", preset: "pulse" } },
  });
  expect(changed.isError).toBeUndefined();
  const changedView = (
    changed.data as {
      widget: {
        specRev: number;
        spec: { accent?: string; skin?: string; animation?: Record<string, unknown> };
        state: Record<string, unknown>;
      };
    }
  ).widget;
  expect(changedView.specRev).toBe(2);
  expect(changedView.spec.skin).toBe("agent");
  expect(changedView.spec.accent).toBe("violet");
  expect(changedView.spec.animation).toEqual({ preset: "pulse", speed: "normal" });
  const apiView = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${widgetId}`)).json()) as {
    widget: { spec: { accent?: string; skin?: string }; accent?: string };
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
      patch: { skin: "agent", accent },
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

  // A legacy example with skin=agent/accent=amber reads as its stored amber, never silently forced to blue.
  const legacy = await call("create_home_widget", {
    title: "Legado âmbar",
    spec: {
      version: 1,
      title: "Legado âmbar",
      accent: "amber",
      skin: "agent",
      kind: "local",
      stateSchema: {},
      actions: {},
      blocks: [{ id: "t", type: "text", style: "title", text: "Legado âmbar" }],
    },
  });
  expect(legacy.isError).toBeUndefined();
  const legacyId = String((legacy.data as { widget: { id: string } }).widget.id);
  const legacyApi = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${legacyId}`)).json()) as {
    widget: { spec: { accent?: string; skin?: string } };
  };
  expect(legacyApi.widget.spec.skin).toBe("agent");
  expect(legacyApi.widget.spec.accent).toBe("amber");
  // A legacy example row already stored in the database as amber stays amber on read/snapshot too.
  await t.db.update(schema.homeWidgets).set({ example: true }).where(eq(schema.homeWidgets.id, legacyId));
  const legacyRead = (await (await owner(`/api/app/organizations/${orgId}/home-widgets/${legacyId}`)).json()) as {
    widget: { spec: { accent?: string; skin?: string }; example: boolean };
  };
  expect(legacyRead.widget.example).toBe(true);
  expect(legacyRead.widget.spec.accent).toBe("amber");
  const legacySnap = (await (
    await owner(`/api/app/organizations/${orgId}/home-widgets/${legacyId}/snapshot`)
  ).json()) as {
    spec: { accent?: string; skin?: string };
  };
  expect(legacySnap.spec.accent).toBe("amber");
});

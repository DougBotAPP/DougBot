import { afterEach, expect, test } from "bun:test";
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

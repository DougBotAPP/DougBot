import { afterEach, describe, expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { readCardSheet, sheetTag } from "@dougbot/ui/blocks/card-sheet";
import type { BlockPart, BlockSpec } from "@dougbot/ui/blocks/spec";
import { createConversationArtifact, createPortalToolSource, insertMessage, PORTAL_CARD_TOOL, workRef } from "../src";
import type { ToolContext } from "../src/tools/types";
import { type Fixture, setup } from "./fixtures";

// A live block of the conversation goes on the card in Gestão as the person saw it
// (docs/adr/doug-0200-the-card-looks-like-the-chat.md): by the server, never typed again by the agent.

const REEL: BlockPart[] = [
  {
    type: "timeline",
    title: "Roteiro",
    items: [
      {
        time: "0-3s",
        stage: "Gancho",
        text: "Your coffee was picked by hand.\n(Seu café foi colhido à mão.)",
        note: "Close no grão, luz da manhã",
        screen: "PICKED BY HAND",
      },
      {
        time: "3-9s",
        stage: "Prova",
        text: "Every lot is roasted on Monday.\n(Cada lote é torrado na segunda.)",
        note: "Corte seco para o torrador",
      },
      { time: "9-14s", stage: "Chamada", text: "Come by on Tuesday.\n(Passe aqui na terça.)", note: "Fachada ao sol" },
    ],
  },
  { type: "copy", label: "Legenda", text: "Roasted on Monday, poured on Tuesday.\n#AuroraCoffee" },
  { type: "copy", label: "Legenda (tradução)", text: "Torrado na segunda, servido na terça." },
] as BlockPart[];

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

async function scene() {
  f = await setup();
  const t = f;
  const agentId = t.agent.id;
  const channelId = t.general.id;
  const block = await createConversationArtifact(
    t.artifactDeps,
    { type: "agent", agentId, channelId, runId: null },
    t.org.id,
    { title: "Reel Café Aurora", content: { kind: "block", spec: { parts: REEL } as BlockSpec } },
  );
  await insertMessage(t.db, {
    orgId: t.org.id,
    channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "Reel pronto",
    meta: { artifacts: [{ id: block.id, version: block.version, title: block.title }] },
  });
  const asked = await insertMessage(t.db, {
    orgId: t.org.id,
    channelId,
    author: { type: "person", userId: t.owner.id },
    body: "aprovado, põe esse roteiro no card",
  });
  const portal = createFakeApprovalPortal();
  const ctx = {
    db: t.db,
    orgId: t.org.id,
    agentId,
    runId: crypto.randomUUID(),
    channelId,
    threadRootId: null,
    triggerMessageId: asked.id,
  } as unknown as ToolContext;
  const tools = await createPortalToolSource({ artifacts: t.artifactDeps, portal }).tools(ctx);
  const tool = tools.find((x) => x.name === PORTAL_CARD_TOOL);
  if (!tool) throw new Error("no portal_card");
  return { block, portal, run: (input: Record<string, unknown>) => tool.execute(input, ctx) };
}

const create = { action: "create", client: "aurora", title: "Reel Café Aurora" };

describe("a card made from a live block", () => {
  for (const by of ["id", "ref"] as const) {
    test(`by its ${by}: every scene, the translation and the caption, drawn as the chat drew it`, async () => {
      const { block, portal, run } = await scene();
      const made = await run({ ...create, description_from: by === "id" ? block.id : workRef(block.id) });
      expect(made.isError ?? false).toBe(false);
      const [card] = await portal.cards();
      const pieces = readCardSheet(card?.description ?? "", "pt-BR") ?? [];
      const script = pieces.flatMap((p) => ("part" in p && p.part.kind === "timeline" ? [p.part] : []))[0];
      expect(script?.items.map((b) => b.time)).toEqual(["0-3s", "3-9s", "9-14s"]);
      expect(card?.description).toContain("Seu café foi colhido à mão.");
      expect(card?.description).toContain("PICKED BY HAND");
      // What goes up on the network is the copy alone, never its support translation.
      expect(card?.caption).toBe("Roasted on Monday, poured on Tuesday.\n#AuroraCoffee");
    });
  }

  test("the block's work typed again by hand is refused, with the ref that puts the block there", async () => {
    const { block, portal, run } = await scene();
    const typed = REEL.flatMap((p) => (p.type === "timeline" ? (p.items as { text: string; note?: string }[]) : []))
      .map((b, i) => `Cena ${i + 1}: ${b.text} ${b.note}`)
      .concat("Roasted on Monday, poured on Tuesday. #AuroraCoffee Torrado na segunda, servido na terça.")
      .join("\n");
    const made = await run({ ...create, description: typed });
    expect(made.isError).toBe(true);
    expect(made.content).toContain(`description_from: "${workRef(block.id)}"`);
    expect(await portal.cards()).toHaveLength(0);
    expect((await run({ ...create, description: typed, description_from: "none" })).isError ?? false).toBe(false);
  });

  test("a card's own briefing stays under the block, once, however many times it is put there", async () => {
    const { block, portal, run } = await scene();
    await run({ ...create, description: "Pasta do bruto: gravações de março", description_from: "none" });
    const [card] = await portal.cards();
    for (let i = 0; i < 2; i++) {
      const put = await run({ action: "update", card: card?.id, description_from: block.id });
      expect(put.isError ?? false).toBe(false);
    }
    const text = (await portal.cards())[0]?.description ?? "";
    expect(text.split(sheetTag(block.id))).toHaveLength(2);
    expect(text.split("Pasta do bruto")).toHaveLength(2);
    expect(text.indexOf("Pasta do bruto")).toBeGreaterThan(text.indexOf(sheetTag(block.id)));
  });

  test("a caption a person wrote on the card stays", async () => {
    const { block, portal, run } = await scene();
    await run({ ...create, caption: "A legenda da equipe", description_from: "none" });
    const [card] = await portal.cards();
    await run({ action: "update", card: card?.id, description_from: block.id });
    expect((await portal.cards())[0]?.caption).toBe("A legenda da equipe");
  });
});

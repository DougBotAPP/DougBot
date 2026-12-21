import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createChannel,
  createComposioSlidesToolSource,
  type GoogleDocRequests,
  googleSlideRequests,
  redoGoogleSlideAction,
  withdrawGoogleSlideActions,
} from "../src";
import { forgetSlideReadings } from "../src/connectors/composio-slides";
import { forgetSharedSlides } from "../src/connectors/google-slides-requests";
import { docsRetry } from "../src/connectors/native/google/docs";
import { addMember, type Fixture, setup } from "./fixtures";
import { box, composioSlidesMock, connectSlides, DECK_ID, DECK_LINK } from "./google-slides-fixtures";
import { runContext } from "./mail-fixtures";

/** Google Slides (docs/adr/doug-0220-google-slides-edits.md): the tools, their card, and "Alterações" with "Retirar". */

let f: Fixture;
afterEach(async () => {
  forgetSlideReadings();
  forgetSharedSlides();
  docsRetry.pausesMs = [0, 300, 900];
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const slides = () => [
  { objectId: "s1", pageElements: [box("t1", "Título velho", "TITLE", { bold: true }), box("b1", "Um\nDois", "BODY")] },
  { objectId: "s2", pageElements: [box("t2", "Fim", "TITLE")] },
];
const replace = (objectId: string, text: string) => [
  { deleteText: { objectId, textRange: { type: "ALL" } } },
  { insertText: { objectId, insertionIndex: 0, text } },
];
const NEW_SLIDE = [
  {
    createSlide: {
      insertionIndex: 1,
      placeholderIdMappings: [{ layoutPlaceholder: { type: "TITLE" }, objectId: "novo1" }],
    },
  },
  { insertText: { objectId: "novo1", insertionIndex: 0, text: "Segundo slide" } },
];

async function open(thumbnail?: () => { contentUrl: string }) {
  f = await setup();
  docsRetry.pausesMs = [0, 1, 1];
  const mock = composioSlidesMock(slides(), ["ca_1"]);
  if (thumbnail) {
    const execute = mock.client.executeTool;
    mock.client.executeTool = async (...args) =>
      args[0] === "GOOGLESLIDES_GET_PAGE_THUMBNAIL2" ? thumbnail() : execute(...args);
  }
  const conn = await connectSlides(f, "ca_1", "ana@acme.com", "google_slides");
  const deps = { db: f.db, composio: { client: mock.client } };
  const place = { documentId: DECK_ID, channelId: f.general.id };
  const who = { actorId: f.owner.id, orgId: f.org.id };
  const source = createComposioSlidesToolSource({ composio: { client: mock.client } });

  async function tool(verb: string, over: Record<string, unknown> = {}) {
    const ctx = { ...(await runContext(f)), ...over };
    const found = (await source.tools(ctx)).find((t) => t.name === `google_slides_${verb}`);
    if (!found) throw new Error(`no ${verb}`);
    return { ctx, tool: found };
  }

  /** The card of an edit, `meanwhile`, and the edit once approved. */
  async function edit(
    requests: Record<string, unknown>[],
    {
      status = "approved",
      channelId = f.general.id,
      meanwhile = () => {},
      meta,
    }: {
      status?: "approved" | "pending" | "refused";
      channelId?: string;
      meanwhile?: () => void;
      meta?: Record<string, unknown>;
    } = {},
  ) {
    const params = { presentation: DECK_LINK, revision_id: mock.state.deck.revisionId, requests };
    const toolUseId = `tool-${crypto.randomUUID()}`;
    const { ctx, tool: t } = await tool("slides_edit", { channelId, toolUseId });
    if (meta)
      await f.db
        .update(schema.messages)
        .set({ meta })
        .where(eq(schema.messages.id, ctx.triggerMessageId as string));
    const shown = await t.preview?.(params, ctx);
    if (!shown?.ok) throw new Error(`no preview: ${JSON.stringify(shown)}`);
    const [row] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId,
        runId: ctx.runId,
        threadRootId: crypto.randomUUID(),
        toolUseId,
        tool: t.name,
        scope: "custom:x:write",
        connectionId: conn.id,
        params: params as never,
        preview: shown.preview,
        actionHash: crypto.randomUUID(),
        title: "Edit Google Slides",
        expiresAt: new Date(Date.now() + 3_600_000),
        status,
      })
      .returning();
    meanwhile();
    const ran = status === "approved" ? await t.execute(params, { ...ctx, approved: true }) : null;
    if (ran && row)
      await f.db
        .update(schema.approvals)
        .set({ executedAt: new Date(), result: { content: ran.content, isError: ran.isError ?? false } })
        .where(eq(schema.approvals.id, row.id));
    forgetSharedSlides();
    return {
      preview: shown.preview,
      ran,
      editId: String((ran?.data as { editId?: string } | undefined)?.editId),
      approvalId: row?.id as string,
    };
  }
  const list = async (actorId = who.actorId, channelId = place.channelId) => {
    forgetSharedSlides();
    return googleSlideRequests(deps, { ...who, actorId }, { ...place, channelId });
  };
  const withdraw = (editId: string, picked: number[], channelId = place.channelId) =>
    withdrawGoogleSlideActions(deps, who, { ...place, channelId }, { editId, actions: picked });
  return { ...mock, conn, deps, place, who, tool, edit, list, withdraw };
}
const actions = (l: GoogleDocRequests) => l.requests.flatMap((r) => r.actions);

describe("reading and editing a presentation", () => {
  test("read gives every text with its id, as outside data, and the revision", async () => {
    const e = await open();
    const { ctx, tool } = await e.tool("slides_read");
    expect(tool.sensitive).toBe(false);
    const out = await tool.execute({ presentation: DECK_LINK }, ctx);
    expect(out.content).toContain("revisionId: r1");
    expect(out.content).toContain('- t1 TITLE\n  "Título velho"');
    expect(out.content).toContain("external_data");
  });

  test("the card shows the words before and after, slide by slide, and the write is pinned to the revision", async () => {
    const e = await open();
    const { preview, ran } = await e.edit([...replace("t1", "Título novo"), ...NEW_SLIDE]);
    expect(preview.target).toMatchObject({ kind: "google_slides", title: "Plano", account: "ana@acme.com" });
    expect(preview.changes).toMatchObject([
      { kind: "replace", before: { text: "Título velho" }, after: { text: "Título novo" }, slide: { number: 1 } },
      { kind: "insert", after: { text: "Segundo slide" }, slide: { number: 2, what: "slide_added" } },
    ]);
    expect(ran?.isError).toBeFalsy();
    expect(e.writes()).toHaveLength(1);
    expect(e.writes()[0]?.args.writeControl).toEqual({ requiredRevisionId: "r1" });
    expect(e.text("t1")).toBe("Título novo");
    expect(e.state.deck.slides).toHaveLength(3);
  });

  test("the history keeps the marked thumbnail before removing and after adding an image", async () => {
    const captured: string[] = [];
    const url = "https://slides.googleusercontent.com/private-slide";
    const e = await open(() => {
      captured.push(e.state.deck.revisionId ?? "missing revision");
      return { contentUrl: url };
    });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/in8AAAAASUVORK5CYII=";
    const fetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        String(input) === url
          ? new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } })
          : fetch(input, init),
      { preconnect: fetch.preconnect },
    );
    try {
      const pt = (magnitude: number) => ({ magnitude, unit: "PT" });
      Object.assign(e.state.deck, { pageSize: { width: pt(200), height: pt(100) } });
      await e.edit([
        {
          createImage: {
            objectId: "foto1",
            url: "https://example.test/photo.png",
            elementProperties: {
              pageObjectId: "s1",
              size: { width: pt(40), height: pt(20) },
              transform: { scaleX: 1, scaleY: 1, translateX: 20, translateY: 10, unit: "PT" },
            },
          },
        },
      ]);
      await e.edit([{ deleteObject: { objectId: "foto1" } }]);
      expect(captured).toEqual(["r2", "r2"]);
      const pictures = actions(await e.list()).map((item) => item.change.slide?.picture);
      expect(pictures).toEqual(
        Array.from({ length: 2 }, () => ({
          png,
          corners: [
            [10, 10],
            [30, 10],
            [30, 30],
            [10, 30],
          ],
        })),
      );
      expect(JSON.stringify(await e.list())).not.toContain(url);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  test("withdrawing the inserted image also restores the existing image adjusted in that edit", async () => {
    const e = await open();
    const original = { scaleX: 0.65, scaleY: 0.71, translateX: 40, translateY: 25, unit: "PT" };
    e.state.deck.slides[0]?.pageElements?.push({ objectId: "photoOld", image: {}, transform: original });
    const applied = await e.edit([
      {
        createImage: {
          objectId: "photoNew",
          url: "https://example.test/photo.png",
          elementProperties: { pageObjectId: "s1" },
        },
      },
      {
        updatePageElementTransform: {
          objectId: "photoOld",
          applyMode: "ABSOLUTE",
          transform: { ...original, scaleX: 0.4, translateX: 5 },
        },
      },
    ]);
    const edits = actions(await e.list());
    expect(edits[0]?.together).toEqual([1]);
    const oldPhoto = e.state.deck.slides[0]?.pageElements?.find((el) => el.objectId === "photoOld");
    if (!oldPhoto?.transform) throw new Error("missing adjusted image");
    const appliedTransform = oldPhoto.transform;
    oldPhoto.transform = { ...appliedTransform, translateX: 90 };
    await expect(e.withdraw(applied.editId, [0])).rejects.toThrow();
    expect(e.state.deck.slides[0]?.pageElements?.some((el) => el.objectId === "photoNew")).toBe(true);
    oldPhoto.transform = appliedTransform;
    await e.withdraw(applied.editId, [0]);
    expect(e.state.deck.slides[0]?.pageElements?.find((el) => el.objectId === "photoOld")?.transform).toEqual(original);
    expect(e.state.deck.slides[0]?.pageElements?.find((el) => el.objectId === "photoNew")).toBeUndefined();
    expect(actions(await e.list()).map((edit) => edit.state)).toEqual(["withdrawn", "withdrawn"]);
  });

  test("nothing is written without a person's card", async () => {
    const e = await open();
    const { ctx, tool } = await e.tool("slides_edit", { toolUseId: "none" });
    const input = { presentation: DECK_ID, revision_id: "r1", requests: replace("t1", "x") };
    expect((await tool.execute(input, { ...ctx, approved: true })).isError).toBe(true);
    expect(e.writes()).toEqual([]);
  });

  test("someone changed the same text after the card: nothing is written over", async () => {
    const e = await open();
    const { ran } = await e.edit(replace("t1", "Título novo"), { meanwhile: () => e.type("t1", "Título da Ana") });
    expect(ran?.isError).toBe(true);
    expect(e.text("t1")).toBe("Título da Ana");
    expect(e.writes()).toEqual([]);
  });

  test("someone typing elsewhere, even as it is written, is read again and stays", async () => {
    const e = await open();
    const { ran } = await e.edit(replace("t1", "Título novo"), {
      meanwhile: () => {
        e.type("b1", "Da Ana");
        e.state.beforeWrite = () => e.type("t2", "Também da Ana");
      },
    });
    expect(ran?.isError).toBeFalsy();
    expect([e.text("t1"), e.text("b1"), e.text("t2")]).toEqual(["Título novo", "Da Ana", "Também da Ana"]);
  });

  test("a presentation no connected account opens says so", async () => {
    const e = await open();
    e.state.owners.clear();
    const { ctx, tool } = await e.tool("slides_read");
    const out = await tool.execute({ presentation: DECK_LINK }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("ana@acme.com");
  });
});

describe("'Alterações' of a presentation", () => {
  test("each change with its state, and one taken back alone, styles and all", async () => {
    const e = await open();
    const { editId } = await e.edit([...replace("t1", "Título novo"), ...NEW_SLIDE]);
    expect(actions(await e.list())).toMatchObject([
      { state: "done", canWithdraw: true, canRedo: true, index: 0 },
      { state: "done", canWithdraw: true, canRedo: true, index: 1 },
    ]);
    const after = await e.withdraw(editId, [0]);
    expect(actions(after).map((a) => a.state)).toEqual(["withdrawn", "done"]);
    expect(e.text("t1")).toBe("Título velho");
    expect(new Set(e.styleOf("t1").map((s) => JSON.stringify(s)))).toEqual(new Set(['{"bold":true}']));
    await expect(e.withdraw(editId, [0])).rejects.toMatchObject({ code: "connector.refused" });

    expect(actions(await e.withdraw(editId, [1])).map((a) => a.state)).toEqual(["withdrawn", "withdrawn"]);
    expect(e.state.deck.slides.map((s) => s.objectId)).toEqual(["s1", "s2"]);
  });

  test("a text or a new slide the person changed since is never taken from them", async () => {
    const e = await open();
    const { editId } = await e.edit([...replace("t1", "Título novo"), ...NEW_SLIDE]);
    e.type("novo1", "Segundo slide, do meu jeito");
    expect(actions(await e.list()).map((a) => [a.state, a.canWithdraw])).toEqual([
      ["done", true],
      ["changed", false],
    ]);
    const sent = e.writes().length;
    await expect(e.withdraw(editId, [1])).rejects.toMatchObject({ code: "connector.excerpt_changed" });
    expect(e.writes()).toHaveLength(sent);
  });

  test("a slide taken out can't come back from here, and says so", async () => {
    const e = await open();
    const { editId } = await e.edit([{ deleteObject: { objectId: "s2" } }]);
    expect(actions(await e.list())).toMatchObject([
      { state: "done", canWithdraw: false, canRedo: true, noWayBack: true, change: { before: { text: "Fim" } } },
    ]);
    await expect(e.withdraw(editId, [0])).rejects.toThrow();
  });

  test("waiting and refused ones show too; an unreadable presentation still shows what was done", async () => {
    const e = await open();
    await e.edit(replace("t1", "Um"));
    await e.edit(replace("t1", "Dois"), { status: "refused" });
    await e.edit(replace("t1", "Três"), { status: "pending" });
    expect(actions(await e.list()).map((a) => a.state)).toEqual(["waiting", "not_applied", "done"]);
    e.state.owners.clear();
    const list = await e.list();
    expect(list.unread).toBe(true);
    expect(actions(list).at(-1)).toMatchObject({ state: "done", canWithdraw: false });
  });

  test("a private conversation has its own list, and its edits never show or go back elsewhere", async () => {
    const e = await open();
    const dm = await createChannel(f.db, f.owner.id, f.org.id, { name: "reservado", visibility: "private" });
    const { editId } = await e.edit(replace("t1", "Segredo"), { channelId: dm.id });
    expect((await e.list()).requests).toEqual([]);
    await expect(e.withdraw(editId, [0])).rejects.toMatchObject({ code: "not_found" });
    expect(actions(await e.list(undefined, dm.id))).toMatchObject([{ state: "done", canWithdraw: true }]);

    const { ctx, tool } = await e.tool("slides_undo");
    expect(await tool.preview?.({ edit_id: editId }, ctx)).toMatchObject({ ok: false });
    const outsider = await addMember(f.db, f.org.id, "member", "zeca");
    await expect(e.list(outsider.id, dm.id)).rejects.toThrow();

    await e.withdraw(editId, [0], dm.id);
    expect(e.text("t1")).toBe("Título velho");
  });

  test("only who could approve it puts it back", async () => {
    const e = await open();
    const { editId } = await e.edit(replace("t1", "Novo"));
    const member = await addMember(f.db, f.org.id, "member", "zeca");
    const who = { ...e.who, actorId: member.id };
    await expect(withdrawGoogleSlideActions(e.deps, who, e.place, { editId, actions: [0] })).rejects.toThrow();
    expect(e.text("t1")).toBe("Novo");
  });

  test("'Refazer': the note reaches the agent, and its new edit settles the old change", async () => {
    const e = await open();
    const { editId } = await e.edit(replace("t1", "Novo"));
    const sent = await redoGoogleSlideAction({ ...e.deps, pubsub: f.pubsub }, e.who, e.place, {
      editId,
      actionIndex: 0,
      note: "mais curto",
    });
    expect(sent).toBeTruthy();
    const rows = await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id));
    const ref = rows.map((m) => m.meta?.googleSlides).find(Boolean) as Record<string, unknown>;
    expect(ref).toMatchObject({ slide: 1, before: "Título velho", now: "Novo", note: "mais curto" });

    await e.edit(replace("t1", "Curto"), { meta: { googleSlides: ref } });
    const states = actions(await e.list()).map((a) => a.state);
    expect(states.sort()).toEqual(["done", "redone"]);
  });

  test("slides_undo puts back all that can, on its own card", async () => {
    const e = await open();
    const { editId } = await e.edit([...replace("t1", "Novo"), { deleteObject: { objectId: "s2" } }]);
    const { ctx, tool } = await e.tool("slides_undo");
    const shown = await tool.preview?.({ edit_id: editId }, ctx);
    expect(shown).toMatchObject({ ok: true, preview: { changes: [{ after: { text: "Título velho" } }] } });
    const approved = { ...ctx, approved: true, toolUseId: "undo-1" };
    // With no card of its own, nothing is undone.
    expect((await tool.execute({ edit_id: editId }, approved)).isError).toBe(true);
    if (!shown?.ok) throw new Error("no preview");
    await f.db.insert(schema.approvals).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: ctx.runId,
      threadRootId: crypto.randomUUID(),
      toolUseId: "undo-1",
      tool: tool.name,
      scope: "custom:x:write",
      params: { edit_id: editId },
      preview: shown.preview,
      actionHash: crypto.randomUUID(),
      title: "Undo",
      expiresAt: new Date(Date.now() + 3_600_000),
      status: "approved",
    });
    // The card settled where it may be undone: a consulted run's own conversation is another one.
    const elsewhere = { ...approved, channelId: crypto.randomUUID() };
    const out = await tool.execute({ edit_id: editId }, elsewhere);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("1 of its changes can't go back");
    expect(e.text("t1")).toBe("Título velho");
  });
});

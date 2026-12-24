import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type Approval,
  approvalView,
  CONNECTOR_ALL,
  createAgent,
  createComposioSlidesToolSource,
  createToolGateway,
  decideApproval,
  googleFileEditRule,
  grantScopes,
  invokeWithChip,
  runWhere,
} from "../src";
import { forgetSlideReadings } from "../src/connectors/composio-slides";
import { needsLook } from "../src/connectors/native/google/slides-plan";
import { addMember, type Fixture, setup } from "./fixtures";
import { box, composioSlidesMock, connectSlides, DECK_ID, DECK_LINK } from "./google-slides-fixtures";
import { runContext } from "./mail-fixtures";

/**
 * "Aprovar sempre nesta apresentação" (docs/adr/doug-0234-google-slides-edits.md, decision 4): one agent's edits of one
 * presentation go in without waiting, but for what a person looks at every time.
 */

let f: Fixture;
afterEach(async () => {
  forgetSlideReadings();
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const EDIT = "google_slides_slides_edit";
const replace = (objectId: string, text: string) => [
  { deleteText: { objectId, textRange: { type: "ALL" } } },
  { insertText: { objectId, insertionIndex: 0, text } },
];
const PICTURE = {
  createImage: { url: "https://example.com/a.png", elementProperties: { pageObjectId: "s1" } },
};

async function world() {
  f = await setup();
  const mock = composioSlidesMock(
    [
      { objectId: "s1", pageElements: [box("t1", "Título velho", "TITLE")] },
      { objectId: "s2", pageElements: [box("t2", "Fim", "TITLE")] },
    ],
    ["ca_1"],
  );
  const conn = await connectSlides(f, "ca_1", "ana@acme.com", "google_slides");
  const tools = createToolGateway({ sources: [createComposioSlidesToolSource({ composio: { client: mock.client } })] });
  const ctx = await runContext(f);
  let calls = 0;
  /** One call as a brain makes it. */
  const call = async (name: string, input: Record<string, unknown>, at = ctx): Promise<Out> => {
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, at.runId));
    if (!run) throw new Error("no run");
    calls += 1;
    return invokeWithChip(
      { deps: { db: f.db, pubsub: f.pubsub }, tools, ctx: at, where: runWhere(run), turnTools: null },
      { id: `call-${calls}`, name, input },
    );
  };
  // The bare id or the link: the same presentation.
  const edit = (requests: Record<string, unknown>[], at = ctx) =>
    call(
      EDIT,
      {
        presentation: calls % 2 ? DECK_ID : DECK_LINK,
        revision_id: mock.state.deck.revisionId,
        requests,
        why: "O Bruno pediu.",
      },
      at,
    );
  const always = (id: string, by = f.owner.id) =>
    decideApproval({ db: f.db, pubsub: f.pubsub }, by, f.org.id, id, { decision: "approve", always: true });
  /** The first card, approved for good. */
  const keep = async (): Promise<Approval> => {
    const first = asked(await edit(replace("t1", "Primeiro")));
    await always(first.id);
    return first;
  };
  return { ...mock, conn, ctx, call, edit, always, keep };
}
type Out = Awaited<ReturnType<typeof invokeWithChip>>;
const asked = (out: Out): Approval => {
  if (out.type !== "approval") throw new Error(`no card: ${JSON.stringify(out).slice(0, 400)}`);
  return out.approval;
};
const answered = (out: Out) => {
  if (out.type !== "result") throw new Error(`it asked: ${out.type}`);
  return out;
};

describe("Aprovar sempre nesta apresentação", () => {
  test("kept on one card, the next edits go in at once, with their card and the way back", async () => {
    const w = await world();
    const first = await w.keep();
    expect(approvalView(first).approveAlways).toEqual({ tool: "slides_edit", actions: [`google-slides:${DECK_ID}`] });

    const out = answered(await w.edit(replace("t1", "Título novo")));
    expect(out.output.isError).toBeFalsy();
    expect(w.text("t1")).toBe("Título novo");
    expect(await f.db.select().from(schema.googleFileEditRules)).toHaveLength(0);
    const [rule] = await f.db.select().from(schema.approvalRules);
    expect(rule).toMatchObject({
      agentId: f.agent.id,
      action: `google-slides:${DECK_ID}`,
      createdByUserId: f.owner.id,
    });
    const [row] = await f.db
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.id, out.ran?.id ?? ""));
    expect(row).toMatchObject({ status: "approved", ruleId: rule?.id, decidedByUserId: f.owner.id });
    expect(row?.preview?.changes).toHaveLength(1);
    const [card] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, row?.messageId ?? ""));
    expect(card?.meta).toMatchObject({ approvalId: row?.id, bodyCode: "approval_by_deck_rule" });
    // The way back is kept, and undoing still asks.
    const editId = String((out.output.data as { editId?: string }).editId);
    expect(await f.db.select().from(schema.googleSlideEdits)).toHaveLength(1);
    expect(
      approvalView(asked(await w.call("google_slides_slides_undo", { edit_id: editId }))).approveAlways,
    ).toBeNull();
  });

  test("once approved on a card, new slides and looks go in; a picture and a deletion still ask, as the card says", async () => {
    const w = await world();
    await w.keep();
    answered(await w.edit([{ createSlide: { objectId: "novo" } }]));
    answered(await w.edit([{ updateTextStyle: { objectId: "t1", style: { bold: true }, fields: "bold" } }]));
    asked(await w.edit([PICTURE]));
    asked(await w.edit([{ deleteObject: { objectId: "s2" } }]));
    expect(w.state.deck.slides.map((s) => s.objectId)).toContain("s2");
  });

  test("an agent that never asks isn't asked, and its edit is kept to undo", async () => {
    const w = await world();
    await f.db.update(schema.agents).set({ approvalsLevel: "never", approvalsLevelOwn: true });
    const out = answered(await w.edit(replace("t1", "Direto")));
    expect(out.output.isError).toBeFalsy();
    expect(w.text("t1")).toBe("Direto");
    expect(await f.db.select().from(schema.approvals)).toHaveLength(0);
    expect(await f.db.select().from(schema.googleSlideEdits)).toHaveLength(1);
  });

  test("the card of a picture or a deletion offers no 'always'", async () => {
    const w = await world();
    expect(approvalView(asked(await w.edit([PICTURE]))).approveAlways).toBeNull();
    expect(approvalView(asked(await w.edit([{ deleteObject: { objectId: "s2" } }]))).approveAlways).toBeNull();
  });

  test("an administrator can enable all edits to one file and revoke the rule", async () => {
    const w = await world();
    const configure = (enabled: boolean, actorId = f.owner.id) =>
      googleFileEditRule(f.db, f.org.id, actorId, f.general.id, "presentation", DECK_ID, enabled);
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(configure(true, member.id)).rejects.toThrow();
    await w.keep();
    const second = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Editor",
        handle: "editor",
        role: "Editor",
        instructions: "Edit slides.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    await grantScopes(f.db, f.org.id, second.id, [{ connectionId: w.conn.id, scope: CONNECTOR_ALL }]);
    const secondRun = await runContext({ ...f, agent: second });
    // The first agent's card said yes for that agent alone.
    asked(await w.edit(replace("t1", "De outro agente"), secondRun));
    await configure(true);
    answered(await w.edit([PICTURE]));
    answered(await w.edit([{ deleteObject: { objectId: "s2" } }], secondRun));
    expect(w.state.deck.slides.some((slide) => slide.objectId === "s2")).toBe(false);
    await configure(false);
    asked(await w.edit(replace("t1", "Espera")));
  });

  test("what a person looks at every time", () => {
    expect(needsLook(replace("t1", "x"))).toBe(false);
    expect(needsLook([{ deleteTableRow: { tableObjectId: "t" } }])).toBe(true);
    expect(needsLook([{ deleteTableColumn: { tableObjectId: "t" } }])).toBe(true);
    const filled = { pageBackgroundFill: { stretchedPictureFill: { contentUrl: "https://example.com/a.png" } } };
    expect(needsLook([{ updatePageProperties: { objectId: "s1", pageProperties: filled } }])).toBe(true);
  });

  test("turned off, it asks again; only who decides may turn it on or off", async () => {
    const w = await world();
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    const first = asked(await w.edit(replace("t1", "Primeiro")));
    await expect(w.always(first.id, member.id)).rejects.toThrow();
    await w.always(first.id);

    answered(await w.edit(replace("t1", "Sem cartão")));
    await expect(
      googleFileEditRule(f.db, f.org.id, member.id, f.general.id, "presentation", DECK_ID, false),
    ).rejects.toThrow();
    await googleFileEditRule(f.db, f.org.id, f.owner.id, f.general.id, "presentation", DECK_ID, false);
    asked(await w.edit(replace("t1", "Segundo")));
  });

  test("an agent set to always ask keeps asking", async () => {
    const w = await world();
    await w.keep();
    await f.db
      .update(schema.agents)
      .set({ approvalsLevel: "always", approvalsLevelOwn: true })
      .where(eq(schema.agents.id, f.agent.id));
    expect(approvalView(asked(await w.edit(replace("t1", "Outro")))).approveAlways).toBeNull();
  });
});

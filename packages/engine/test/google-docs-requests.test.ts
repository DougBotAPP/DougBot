import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createChannel,
  createComposioDocsToolSource,
  forgetDocsAccounts,
  type GoogleDocAction,
  type GoogleDocRequests,
  googleDocRequests,
  googleDocView,
  redoGoogleDocAction,
  undoGoogleDocEdit,
  withdrawGoogleDocActions,
} from "../src";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import {
  applyRequests,
  inverseOf,
  inverseWithout,
  placesOf,
  readDocument,
  requestsFor,
  resolveOperations,
} from "../src/connectors/native/google/docs-plan";
import { composioDocsMock, connectDocs, DOC_ID } from "./composio-docs-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";
import { runContext } from "./mail-fixtures";

/** "Alterações" (docs/adr/doug-0219-google-docs-edits.md, decision 13): each action of a request, and "Retirar". */

let f: Fixture;
afterEach(async () => {
  forgetDocsAccounts();
  forgetDocReadings();
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

type Operations = Parameters<typeof resolveOperations>[1];

/** A document in a conversation, and an agent that edits it. */
async function open(paragraphs: string[]) {
  f = await setup();
  const { client, state } = composioDocsMock(paragraphs, ["ca_1"]);
  const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
  const deps = { db: f.db, composio: { client } };
  const place = { documentId: DOC_ID, channelId: f.general.id };
  const who = { actorId: f.owner.id, orgId: f.org.id };

  /** A person's message in the conversation and the run it starts. */
  async function ask(body: string, channelId = f.general.id) {
    const [message] = await f.db
      .insert(schema.messages)
      .values({ orgId: f.org.id, channelId, authorType: "person", authorUserId: f.owner.id, body })
      .returning();
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId,
        threadRootId: message?.id as string,
        triggerMessageId: message?.id as string,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    return run?.id as string;
  }

  /** The card of an edit, and the edit itself once approved. */
  async function edit(
    runId: string | null,
    operations: Operations,
    {
      status = "approved",
      channelId = f.general.id,
    }: { status?: "approved" | "pending" | "refused"; channelId?: string } = {},
  ) {
    const params = { document: DOC_ID, revision_id: state.doc.revisionId, operations };
    const source = createComposioDocsToolSource({ composio: { client } });
    const ctx = { ...(await runContext(f)), ...(runId ? { runId } : {}) };
    const tool = (await source.tools(ctx)).find((t) => t.name === "google_docs_docs_edit");
    if (!tool?.preview) throw new Error("no docs_edit");
    const shown = await tool.preview(params, ctx);
    if (!shown.ok) throw new Error("no preview");
    const ran = status === "approved" ? await tool.execute(params, { ...ctx, approved: true }) : null;
    const [row] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId,
        runId,
        threadRootId: crypto.randomUUID(),
        toolUseId: `tool-${crypto.randomUUID()}`,
        tool: "google_docs_docs_edit",
        scope: "custom:x:write",
        connectionId: conn.id,
        params: params as never,
        preview: shown.preview,
        actionHash: crypto.randomUUID(),
        title: "Edit Google Doc",
        expiresAt: new Date(Date.now() + 3_600_000),
        status,
        ...(ran ? { executedAt: new Date(), result: { content: ran.content, isError: false } } : {}),
      })
      .returning();
    forgetDocReadings();
    return { approvalId: row?.id as string, editId: String((ran?.data as { editId?: string } | undefined)?.editId) };
  }

  const text = () => readDocument(state.doc).text;
  const lines = () => text().split("\n").slice(0, -1);
  /** Someone writes in Google. */
  const writes = (change: (lines: string[]) => string[]) => {
    state.revision += 1;
    state.doc = fakeDoc(change(lines()), `rev-${state.revision}`, { documentId: DOC_ID });
    forgetDocReadings();
  };
  const list = (actorId = who.actorId) => googleDocRequests(deps, { ...who, actorId }, place);
  const withdraw = (editId: string, actions: number[]) =>
    withdrawGoogleDocActions(deps, who, place, { editId, actions });
  return { deps, who, place, state, ask, edit, text, lines, writes, list, withdraw };
}

const actions = (list: GoogleDocRequests): GoogleDocAction[] => list.requests.flatMap((r) => r.actions);
const states = (list: GoogleDocRequests) => actions(list).map((a) => a.state);

const CONTRACT = ["Contrato", "Prazo: 30 dias.", "Multa: 2%.", "Foro: Recife.", "Fim."];
const THREE: Operations = [
  { type: "replace_text", find: "30 dias", replace: "45 dias úteis" },
  { type: "replace_text", find: "2%", replace: "5%" },
  { type: "insert_text", after: "Foro: Recife", text: " e Olinda" },
];

describe("what was asked on a document, action by action", () => {
  test("grouped by request, with who asked, the agent and each action's text before and after", async () => {
    const e = await open(CONTRACT);
    const first = await e.ask("@Doug ajusta o prazo e a multa,\n por favor");
    await e.edit(first, THREE.slice(0, 1));
    await e.edit(first, [{ type: "replace_text", find: "2%", replace: "5%" }]);
    await e.edit(await e.ask("tira o fim"), [{ type: "delete_text", find: "Fim" }], { status: "pending" });

    const { requests, unread } = await e.list();
    expect(unread).toBe(false);
    expect(requests.map((r) => [r.asked?.text, r.asked?.by, r.agent?.id])).toEqual([
      ["tira o fim", f.owner.name, f.agent.id],
      ["ajusta o prazo e a multa, por favor", f.owner.name, f.agent.id],
    ]);
    expect(requests[0]?.actions).toMatchObject([{ state: "waiting", canWithdraw: false, change: { kind: "delete" } }]);
    // Two calls of one request are one group.
    expect(requests[1]?.actions).toMatchObject([
      {
        state: "done",
        canWithdraw: true,
        change: { before: { text: "30 dias" }, after: { lead: "Contrato\nPrazo: ", text: "45 dias úteis" } },
      },
      { state: "done", canWithdraw: true, change: { before: { text: "2%" }, after: { text: "5%" } } },
    ]);
  });

  test("an old edit stays in the list, and one refused says nothing was applied", async () => {
    const e = await open(CONTRACT);
    const old = await e.edit(await e.ask("prazo"), THREE.slice(0, 1));
    await e.edit(await e.ask("multa"), [{ type: "replace_text", find: "2%", replace: "9%" }], { status: "refused" });
    const long = new Date(Date.now() - 90 * 86_400_000);
    await f.db
      .update(schema.approvals)
      .set({ createdAt: long, executedAt: long })
      .where(eq(schema.approvals.id, old.approvalId));
    await f.db.update(schema.googleDocEdits).set({ createdAt: long });
    expect(states(await e.list())).toEqual(["not_applied", "done"]);
  });

  test("an edit asked in another conversation never shows, nor to who isn't in this one", async () => {
    const e = await open(CONTRACT);
    const dm = await createChannel(f.db, f.owner.id, f.org.id, { name: "reservado", visibility: "private" });
    await e.edit(await e.ask("segredo", dm.id), THREE.slice(0, 1), { channelId: dm.id });
    expect((await e.list()).requests).toEqual([]);
    const inside = await googleDocRequests(e.deps, e.who, { ...e.place, channelId: dm.id });
    expect(inside.requests.map((r) => r.asked?.text)).toEqual(["segredo"]);
    const { editId } = inside.requests[0]?.actions[0] ?? {};
    await expect(
      redoGoogleDocAction({ ...e.deps, pubsub: f.pubsub }, e.who, e.place, {
        editId: editId as string,
        actionIndex: 0,
        note: "again",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(e.withdraw(editId as string, [0])).rejects.toMatchObject({ code: "not_found" });
    const outsider = await addMember(f.db, f.org.id, "member", "zeca");
    await expect(
      googleDocRequests(e.deps, { ...e.who, actorId: outsider.id }, { ...e.place, channelId: dm.id }),
    ).rejects.toThrow();
  });

  test("an edit with no card (an agent that never asks) is of its run's conversation", async () => {
    const e = await open(CONTRACT);
    const { approvalId } = await e.edit(await e.ask("prazo"), THREE.slice(0, 1));
    await f.db.delete(schema.approvals).where(eq(schema.approvals.id, approvalId));
    const list = await e.list();
    expect(list.requests.map((r) => r.asked?.text)).toEqual(["prazo"]);
    expect(actions(list)).toMatchObject([{ state: "done", canWithdraw: true, approvalId: null }]);
  });

  test("the document can't be read: what was done still shows, and nothing can be put back", async () => {
    const e = await open(CONTRACT);
    await e.edit(await e.ask("prazo"), THREE.slice(0, 1));
    e.state.owners.clear();
    const list = await e.list();
    expect(list.unread).toBe(true);
    expect(actions(list)).toMatchObject([{ state: "done", canWithdraw: false }]);
  });
});

describe("'Retirar': one action of a request goes back", () => {
  test("the middle one alone: the others stay, and each can still go back after it, in any order", async () => {
    const e = await open(CONTRACT);
    const { editId, approvalId } = await e.edit(await e.ask("três coisas"), THREE);
    const after = await e.withdraw(editId, [1]);
    expect(e.lines()).toEqual(["Contrato", "Prazo: 45 dias úteis.", "Multa: 2%.", "Foro: Recife e Olinda.", "Fim."]);
    expect(states(after)).toEqual(["done", "withdrawn", "done"]);
    expect(actions(after)[1]).toMatchObject({ canWithdraw: false, settledAt: expect.any(String) });
    // The document's own view: what stands is what the edit still has there.
    const who = { ...e.who, approvalId };
    expect(await googleDocView(e.deps, who)).toMatchObject({ state: "applied", canUndo: true, marks: 2 });
    await expect(e.withdraw(editId, [1])).rejects.toMatchObject({ code: "connector.refused" });

    await e.withdraw(editId, [2]);
    expect(states(await e.withdraw(editId, [0]))).toEqual(["withdrawn", "withdrawn", "withdrawn"]);
    expect(e.lines()).toEqual(CONTRACT);
    expect(await googleDocView(e.deps, who)).toMatchObject({ state: "undone", canUndo: false });
  });

  test("'Desfazer' after it puts back the rest, never twice", async () => {
    const e = await open(CONTRACT);
    const { editId, approvalId } = await e.edit(await e.ask("três coisas"), THREE);
    await e.withdraw(editId, [0]);
    expect(await undoGoogleDocEdit(e.deps, { ...e.who, approvalId })).toMatchObject({ state: "undone" });
    expect(e.lines()).toEqual(CONTRACT);
    expect(states(await e.list())).toEqual(["withdrawn", "withdrawn", "withdrawn"]);
  });

  test("with the person's own words written around it: theirs stay", async () => {
    const e = await open(CONTRACT);
    const { editId } = await e.edit(await e.ask("três coisas"), THREE);
    e.writes((l) => [
      "Contrato revisado",
      "Um parágrafo do André.",
      `${l[1]} Conta da assinatura.`,
      `Atenção. ${l[2]}`,
      ...l.slice(3),
    ]);
    await e.withdraw(editId, [0]);
    await e.withdraw(editId, [1]);
    expect(e.lines()).toEqual([
      "Contrato revisado",
      "Um parágrafo do André.",
      "Prazo: 30 dias. Conta da assinatura.",
      "Atenção. Multa: 2%.",
      "Foro: Recife e Olinda.",
      "Fim.",
    ]);
  });

  test("an excerpt someone changed isn't written over, and the others still go back", async () => {
    const e = await open(CONTRACT);
    const { editId } = await e.edit(await e.ask("três coisas"), THREE);
    e.writes((l) => l.map((x) => x.replace("5%", "7,5%")));
    const list = await e.list();
    expect(states(list)).toEqual(["done", "changed", "done"]);
    expect(actions(list)[1]).toMatchObject({ canWithdraw: false, canRedo: true });
    const { updates } = e.state;
    const sent = updates.length;
    await expect(e.withdraw(editId, [1])).rejects.toMatchObject({ code: "connector.excerpt_changed" });
    expect(updates).toHaveLength(sent);
    await e.withdraw(editId, [0]);
    expect(e.lines()[1]).toBe("Prazo: 30 dias.");
    expect(e.lines()[2]).toBe("Multa: 7,5%.");
  });

  test("two that touch go back together, and never one without the other", async () => {
    const e = await open(["Valor: dez mil reais por mês.", "Fim."]);
    const { editId } = await e.edit(await e.ask("valor"), [
      { type: "replace_text", find: "dez mil", replace: "doze mil" },
      { type: "replace_text", find: " reais por mês", replace: " por mês" },
      { type: "replace_text", find: "Fim", replace: "Obrigado" },
    ]);
    expect(actions(await e.list()).map((a) => a.together)).toEqual([[1], [0], []]);
    await expect(e.withdraw(editId, [0])).rejects.toMatchObject({ code: "connector.goes_together" });
    expect(states(await e.withdraw(editId, [0, 1]))).toEqual(["withdrawn", "withdrawn", "done"]);
    expect(e.lines()).toEqual(["Valor: dez mil reais por mês.", "Obrigado."]);
  });

  test("only who could approve the edit puts an action of it back", async () => {
    const e = await open(CONTRACT);
    const { editId } = await e.edit(await e.ask("prazo"), THREE.slice(0, 1));
    const member = await addMember(f.db, f.org.id, "member", "zeca");
    const who = { ...e.who, actorId: member.id };
    const seen = await googleDocRequests(e.deps, who, e.place).catch(() => null);
    expect(seen?.requests.flatMap((r) => r.actions).some((a) => a.canWithdraw) ?? false).toBe(false);
    await expect(
      redoGoogleDocAction({ ...e.deps, pubsub: f.pubsub }, who, e.place, { editId, actionIndex: 0, note: "again" }),
    ).rejects.toThrow();
    await expect(withdrawGoogleDocActions(e.deps, who, e.place, { editId, actions: [0] })).rejects.toThrow();
    expect(e.lines()[1]).toBe("Prazo: 45 dias úteis.");
  });
});

describe("the others' places once an action went back", () => {
  test("every one of them, in any order, on text that repeats and seams at one place", () => {
    const before = ["a a a b b b", "a a a b b b", "x a a y"];
    const model = readDocument(fakeDoc(before));
    const operations: Operations = [
      { type: "delete_text", find: "x " },
      { type: "replace_text", find: "a a y", replace: "a a a b b b" },
      { type: "insert_text", text: "a a a b b b" },
    ];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const order of orders) {
      const changes = resolveOperations(model, operations);
      const lines = (cells: (string | null)[]) =>
        cells
          .filter((c) => c !== null)
          .join("")
          .split("\n")
          .slice(0, -1);
      let doc = fakeDoc(lines(applyRequests(model, requestsFor(changes, null))));
      let inverse = inverseOf(changes, applyRequests(model, requestsFor(changes, null)));
      let left = [0, 1, 2];
      for (const i of order) {
        const now = readDocument(doc);
        const found = placesOf(
          now,
          left.map((k) => inverse[k] as (typeof inverse)[number]),
        );
        const places = inverse.map((_, k) => (left.includes(k) ? (found[left.indexOf(k)] ?? null) : null));
        const place = places[i];
        if (!place) throw new Error(`action ${i} lost in ${order}`);
        inverse = inverseWithout(now, inverse, places, [i]);
        doc = fakeDoc(lines(applyRequests(now, requestsFor([place], null))));
        left = left.filter((k) => k !== i);
      }
      expect(readDocument(doc).text).toBe(`${before.join("\n")}\n`);
    }
  });
});

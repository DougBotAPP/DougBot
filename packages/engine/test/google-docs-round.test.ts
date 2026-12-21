import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  CONNECTOR_ALL,
  createComposioDocsToolSource,
  createFileArtifact,
  decideApprovals,
  drainOutbox,
  forgetDocsAccounts,
  googleDocByLink,
  googleDocPicture,
  googleDocRequests,
  googleDocView,
  grantScopes,
  openDm,
  postPersonMessage,
  type ToolSource,
  undoGoogleDocEdit,
  withdrawGoogleDocActions,
} from "../src";
import { docRoundLocks, replacesDocEdit } from "../src/connectors/google-doc-round";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import { docsRetry } from "../src/connectors/native/google/docs";
import { previewOf, readDocument } from "../src/connectors/native/google/docs-plan";
import { composioDocsMock, connectDocs, DOC_ID, LINK, png } from "./composio-docs-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";
import { fakeDoc, PICTURE } from "./google-docs-fixtures";

/**
 * Rounds (docs/adr/doug-0219-google-docs-edits.md, decision 17): several agents on one Google Doc, one card, each
 * change decided and written on its own; the same with one agent in private. Google, Composio and the model are fakes;
 * the runs, cards, approvals and what is kept are the real ones.
 */

let f: Fixture;
const pauses = docsRetry.pausesMs;
afterEach(async () => {
  docsRetry.pausesMs = pauses;
  forgetDocsAccounts();
  forgetDocReadings();
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const WHY = "A Ana pediu esta mudança no documento da proposta.";
const START = ["Proposta", "Valor: R$ 10 mil por mês.", "Prazo: 30 dias.", "Fim."];
type Operation = Record<string, unknown>;
const replace = (find: string, to: string): Operation => ({ type: "replace_text", find, replace: to });

async function open(paragraphs = START) {
  const { client, state } = composioDocsMock(paragraphs, ["ca_1"]);
  /** What each agent asks for next, one turn each; nothing left: it ends without a word. */
  const next: Record<string, Operation[][][]> = { dev: [], copy: [] };
  const docs: ToolSource = {
    name: "docs",
    tools: (ctx) => createComposioDocsToolSource({ composio: { client }, artifacts: f.artifactDeps }).tools(ctx),
  };
  f = await setup({
    toolSources: [docs],
    reply: (req) => {
      const me = JSON.stringify(req).includes("You are Copy") ? "copy" : "dev";
      const calls = next[me]?.shift();
      if (!calls) return { chunks: ["Certo."] };
      return {
        chunks: ["Vou propor."],
        toolUses: calls.map((operations) => ({
          name: "google_docs_docs_edit",
          input: { document: LINK, revision_id: state.doc.revisionId, operations, why: WHY },
        })),
      };
    },
  });
  const [copy] = await f.db
    .insert(schema.agents)
    .values({
      orgId: f.org.id,
      name: "Copy",
      handle: "copy",
      model: "claude-sonnet-5-5",
      ownerUserId: f.owner.id,
      credentialId: f.credential.id,
    })
    .returning();
  if (!copy) throw new Error("no agent");
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: copy.id });
  const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
  await grantScopes(f.db, f.org.id, copy.id, [{ connectionId: conn.id, scope: CONNECTOR_ALL }]);
  const person = { type: "person" as const, userId: f.owner.id };
  const file = await createFileArtifact(f.artifactDeps, person, f.org.id, {
    title: "Capa",
    name: "capa.png",
    bytes: png(640, 320),
    contentType: "image/png",
    channelId: f.general.id,
  });

  const deps = { db: f.db, pubsub: f.pubsub, composio: { client } };
  const who = { actorId: f.owner.id, orgId: f.org.id };
  const say = async (body: string, channelId = f.general.id) => {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body });
    await drainOutbox(f.db, f.handlers);
  };
  const rows = () => f.db.select().from(schema.approvals).orderBy(schema.approvals.createdAt, schema.approvals.id);
  const of = async (agentId: string) => (await rows()).filter((r) => r.agentId === agentId);
  const decide = async (ids: string[], decision: "approve" | "refuse") => {
    await decideApprovals({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { ids, decision });
    await drainOutbox(f.db, f.handlers);
    forgetDocReadings();
  };
  const lines = () => readDocument(state.doc).paragraphs.map((p) => p.text);
  /** Someone writes in Google, their pictures and the agents' staying. */
  const writes = (change: (lines: string[]) => string[]) => {
    state.revision += 1;
    const kept = readDocument(state.doc).pictures.map((p) => p.id);
    state.doc = fakeDoc(change(lines()), `rev-${state.revision}`, { documentId: DOC_ID }, kept);
    forgetDocReadings();
  };
  const place = { documentId: DOC_ID, channelId: f.general.id };
  return { state, next, deps, who, copy, file, person, say, rows, of, decide, lines, writes, place };
}

const picture = (id: string, after?: string): Operation => ({
  type: "insert_image",
  image: id,
  ...(after ? { after } : {}),
});
const cards = (rows: { messageId: string | null }[]) => new Set(rows.map((r) => r.messageId)).size;

describe("two agents in a group", () => {
  test("a picture and a text on one card, a person writing meanwhile; both go in, and one undone leaves the other", async () => {
    const e = await open();
    e.next.dev = [[[picture(e.file.id, "Proposta")]]];
    e.next.copy = [[[replace("R$ 10 mil", "R$ 12 mil")]]];
    await e.say("@dev põe a capa e @copy ajusta o valor");

    const asked = await e.rows();
    expect(asked.map((r) => r.status)).toEqual(["pending", "pending"]);
    expect(new Set(asked.map((r) => r.agentId))).toEqual(new Set([f.agent.id, e.copy.id]));
    expect(cards(asked)).toBe(1);
    // Nothing was written nor left in anyone's Drive before the decision.
    expect(e.state.updates).toEqual([]);
    expect(e.state.helpers).toEqual([]);
    const inbox = await f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "approval"));
    expect(inbox.map((n) => n.count)).toEqual([2]);
    const dev = (await e.of(f.agent.id))[0];
    expect(dev?.preview?.changes).toMatchObject([
      { kind: "insert", image: { artifactId: e.file.id, version: 1, name: "capa.png" } },
    ]);

    // The panel marks what both will change, whichever it was opened from.
    const waiting = await googleDocView(e.deps, { ...e.who, approvalId: dev?.id as string });
    expect([waiting.state, waiting.marks]).toEqual(["pending", 2]);
    // Each mark says whose it is; the picture comes through the approval that puts it in.
    const marked = waiting.paragraphs.flatMap((p) => p.segments).filter((s) => s.mark);
    expect(marked).toMatchObject([
      { by: f.agent.name, image: { approvalId: dev?.id, artifactId: e.file.id, name: "capa.png" } },
      { by: "Copy", text: "R$ 10 mil" },
    ]);

    e.writes((l) => ["Rascunho da Ana", ...l.slice(0, 3), "Prazo combinado com a Ana.", ...l.slice(3)]);
    await e.decide(
      asked.map((r) => r.id),
      "approve",
    );
    const both = [
      "Rascunho da Ana",
      "Proposta",
      PICTURE,
      "Valor: R$ 12 mil por mês.",
      "Prazo: 30 dias.",
      "Prazo combinado com a Ana.",
      "Fim.",
    ];
    expect(e.lines()).toEqual(both);
    const after = await googleDocView(e.deps, { ...e.who, approvalId: dev?.id as string });
    expect(after.paragraphs.flatMap((p) => p.segments).filter((s) => s.mark)).toMatchObject([
      { by: f.agent.name, mark: "changed", image: { approvalId: dev?.id, artifactId: e.file.id } },
      { by: "Copy", mark: "changed" },
    ]);
    expect(e.state.helpers).toHaveLength(1);
    expect(e.state.helpers[0]).toMatch(/pode apagar|can be deleted/);

    const { requests } = await googleDocRequests(e.deps, e.who, e.place);
    expect(new Set(requests.map((r) => r.agent?.name))).toEqual(new Set([f.agent.name, "Copy"]));
    const actions = requests.flatMap((r) => r.actions);
    const put = actions.find((a) => a.change.image);
    expect(put).toMatchObject({ state: "done", canWithdraw: true, canRedo: false });
    expect(actions.find((a) => !a.change.image)).toMatchObject({ state: "done", canWithdraw: true, canRedo: true });

    // "Retirar" on the picture: the other agent's text and the person's lines stay.
    await withdrawGoogleDocActions(e.deps, e.who, e.place, { editId: put?.editId as string, actions: [0] });
    expect(e.lines()).toEqual(both.filter((l) => l !== PICTURE));
  });

  test("undoing the text keeps the picture, and the picture's thumbnail is only for who sees its approval", async () => {
    const e = await open();
    e.next.dev = [[[picture(e.file.id)]]];
    e.next.copy = [[[replace("30 dias", "45 dias")]]];
    await e.say("@dev põe a capa e @copy ajusta o prazo");
    await e.decide(
      (await e.rows()).map((r) => r.id),
      "approve",
    );
    const [text] = await e.of(e.copy.id);
    await undoGoogleDocEdit(e.deps, { ...e.who, approvalId: text?.id as string });
    expect(e.lines()).toEqual([...START, PICTURE]);

    const [put] = await e.of(f.agent.id);
    const drive = { ...e.deps, artifacts: f.artifactDeps };
    const at = { ...e.who, approvalId: put?.id as string };
    expect((await googleDocPicture(drive, at, e.file.id)).body.byteLength).toBeGreaterThan(0);
    await expect(googleDocPicture(drive, { ...e.who, approvalId: text?.id as string }, e.file.id)).rejects.toThrow();
    const outsider = await addMember(f.db, f.org.id, "member", "zeca");
    await f.db.update(schema.channels).set({ visibility: "private" }).where(eq(schema.channels.id, f.general.id));
    await expect(googleDocPicture(drive, { ...at, actorId: outsider.id }, e.file.id)).rejects.toThrow();
  });

  test("refusing one change leaves the others, also of the same agent", async () => {
    const e = await open();
    e.next.dev = [[[replace("Proposta", "Orçamento")], [replace("Fim", "Até logo")]]];
    e.next.copy = [[[replace("30 dias", "45 dias")]]];
    await e.say("@dev e @copy ajustem");
    const asked = await e.rows();
    expect(asked).toHaveLength(3);
    expect(cards(asked)).toBe(1);
    const mine = await e.of(f.agent.id);
    const title = mine.find((r) => JSON.stringify(r.params).includes("Orçamento"))?.id as string;
    // Approved together, then one refused after: the order they were asked in holds nothing back.
    await decideApprovals({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      ids: asked.filter((r) => r.id !== title).map((r) => r.id),
      decision: "approve",
    });
    await e.decide([title], "refuse");
    expect(e.lines()).toEqual(["Proposta", "Valor: R$ 10 mil por mês.", "Prazo: 45 dias.", "Até logo."]);
  });

  test("both on the same excerpt: the first stands, the second writes nothing and is proposed again", async () => {
    docsRetry.pausesMs = [0, 1, 1];
    const e = await open();
    e.next.dev = [[[replace("R$ 10 mil", "R$ 12 mil")]]];
    e.next.copy = [[[replace("R$ 10 mil", "R$ 15 mil")]]];
    await e.say("@dev e @copy ajustem o valor");
    const [dev] = await e.of(f.agent.id);
    const [copy] = await e.of(e.copy.id);
    expect(copy?.messageId).toBe(dev?.messageId as string);
    await e.decide([dev?.id as string], "approve");
    e.next.copy = [[[replace("R$ 12 mil", "R$ 15 mil")]]];
    await e.decide([copy?.id as string], "approve");
    expect(e.lines()[1]).toBe("Valor: R$ 12 mil por mês.");
    const again = (await e.of(e.copy.id)).at(-1);
    expect(again?.status).toBe("pending");
    // Nothing else waited: a new round.
    expect(again?.messageId).not.toBe(dev?.messageId as string);
    await e.decide([again?.id as string], "approve");
    expect(e.lines()[1]).toBe("Valor: R$ 15 mil por mês.");
  });

  test("an excerpt a person changed is asked again on the same card while another change waits", async () => {
    docsRetry.pausesMs = [0, 1, 1];
    const e = await open();
    e.next.dev = [[[replace("R$ 10 mil", "R$ 12 mil")]]];
    e.next.copy = [[[replace("30 dias", "45 dias")]]];
    await e.say("@dev e @copy ajustem");
    const [dev] = await e.of(f.agent.id);
    e.writes((l) => l.map((x) => x.replace("R$ 10 mil", "R$ 9 mil")));
    e.next.dev = [[[replace("R$ 9 mil", "R$ 12 mil")]]];
    await e.decide([dev?.id as string], "approve");
    expect(e.lines()[1]).toBe("Valor: R$ 9 mil por mês.");
    const mine = await e.of(f.agent.id);
    expect(mine.map((r) => r.status)).toEqual(["approved", "pending"]);
    expect(mine[1]?.messageId).toBe(dev?.messageId as string);
    await e.decide(
      (await e.rows()).filter((r) => r.status === "pending").map((r) => r.id),
      "approve",
    );
    expect(e.lines().slice(1, 3)).toEqual(["Valor: R$ 12 mil por mês.", "Prazo: 45 dias."]);
  });

  test("other deciders, another document's edit or another kind of request: a card of its own", async () => {
    const e = await open();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await f.db.update(schema.agents).set({ ownerUserId: bia.id }).where(eq(schema.agents.id, e.copy.id));
    e.next.dev = [[[replace("R$ 10 mil", "R$ 12 mil")]]];
    e.next.copy = [[[replace("30 dias", "45 dias")]]];
    await e.say("@dev e @copy ajustem");
    expect(cards(await e.rows())).toBe(2);
  });
});

describe("one agent asking twice", () => {
  test("another excerpt: both wait, on one card", async () => {
    const e = await open();
    e.next.dev = [[[replace("Proposta", "Orçamento")]], [[replace("Fim", "Até logo")]]];
    await e.say("@dev ajusta o título");
    await e.say("@dev agora ajusta o fim");
    const asked = await e.rows();
    expect(asked.map((r) => r.status)).toEqual(["pending", "pending"]);
    expect(cards(asked)).toBe(1);
  });

  test("the same excerpt again takes the older one's place, though the document moved in between", async () => {
    const e = await open();
    e.next.dev = [[[replace("R$ 10 mil", "R$ 12 mil")]], [[replace("Valor: R$ 10 mil por mês", "Valor: R$ 11 mil")]]];
    await e.say("@dev ajusta o valor");
    e.writes((l) => ["Nova linha", ...l]);
    await e.say("@dev melhor onze");
    const asked = await e.rows();
    expect(asked.map((r) => r.status)).toEqual(["canceled", "pending"]);
    expect(asked[0]?.supersededById).toBe(asked[1]?.id as string);
  });

  test("a narrower change, a style or another text at the same place loses nothing", async () => {
    const e = await open();
    e.next.dev = [
      [[replace("Valor: R$ 10 mil por mês", "Preço: R$ 12 mil por mês")]],
      [[replace("por mês", "mensais")]],
      [[{ type: "format", find: "Valor: R$ 10 mil por mês", bold: true }]],
      [[{ type: "insert_text", after: "Fim.", text: " Assinado por Ana." }]],
      [[{ type: "insert_text", after: "Fim.", text: "\nAnexo: tabela de preços" }]],
      [[picture(e.file.id, "Fim.")]],
    ];
    for (let i = 0; i < 6; i++) await e.say(`@dev ajuste ${i}`);
    expect((await e.rows()).map((r) => r.status)).toEqual(new Array(6).fill("pending"));
  });

  test("the same picture asked again at the same place replaces the older request", async () => {
    const e = await open();
    e.next.dev = [[[picture(e.file.id, "Fim.")]], [[{ ...picture(e.file.id, "Fim."), width: 200 }]]];
    await e.say("@dev põe a capa");
    await e.say("@dev menor");
    expect((await e.rows()).map((r) => r.status)).toEqual(["canceled", "pending"]);
  });
});

describe("what tells one place from another alike", () => {
  const LINES = ["Capa", "Um texto.", "Assinaturas", "Cláusula 3.", "Outro texto.", "Fim."];

  test("the same picture, or words alike, put somewhere else: both wait", async () => {
    const e = await open(LINES);
    e.next.dev = [
      [[picture(e.file.id)]],
      [[picture(e.file.id, "Capa")]],
      [[{ type: "insert_text", text: "Assinado por Ana." }]],
      [[{ type: "insert_text", after: "Cláusula 3.", text: "\nAssinado por Bia." }]],
    ];
    for (let i = 0; i < 4; i++) await e.say(`@dev ajuste ${i}`);
    expect((await e.rows()).map((r) => r.status)).toEqual(new Array(4).fill("pending"));
  });

  test("the same passage standing twice: one place's request never takes the other's", () => {
    const clause = "O pagamento é feito até o quinto dia útil.";
    const lines = ["Contrato de Ana", clause, "Multa de 2%.", "Contrato de Bia", clause, "Multa de 2%.", "Fim."];
    const model = readDocument(fakeDoc(lines));
    const at = (nth: number) => {
      const i = nth === 0 ? model.text.indexOf(clause) : model.text.lastIndexOf(clause);
      const start = model.at[i] as number;
      const change = { kind: "replace" as const, start, end: start + clause.length, old: clause, text: "Pix." };
      return {
        tool: "google_docs_docs_edit",
        params: {},
        preview: {
          target: { kind: "google_doc", title: "Contrato", url: LINK, account: null },
          changes: previewOf(model, [change], "t.0"),
        },
      };
    };
    expect(replacesDocEdit(at(1), at(0))).toBe(false);
    expect(replacesDocEdit(at(0), at(0))).toBe(true);
  });
});

test("two agents asking for the same two documents in opposite orders: neither blocks the other", async () => {
  await open();
  const ask = (doc: string) =>
    ({
      orgId: f.org.id,
      tool: "google_docs_docs_edit",
      params: { document: doc },
      ruleId: null,
      preview: DOC,
    }) as never;
  const DOC = { target: { kind: "google_doc", title: "", url: null, account: null }, changes: [] };
  const [a, b] = ["https://docs.google.com/document/d/aaaaaaaaaaaaaaaaaaaaaaaaa1/edit", LINK];
  const keys = (docs: string[]) => docRoundLocks(docs.map(ask));
  expect(keys([a as string, b as string])).toEqual(keys([b as string, a as string, a as string]));
  expect(keys([a as string, b as string])).toHaveLength(2);
});

describe("a private conversation", () => {
  test("one agent alone: a picture and a text, approved, undone; nothing of it shows in the group", async () => {
    const e = await open();
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const secret = "Desconto só para a Ana";
    e.next.dev = [[[picture(e.file.id, "Proposta")], [replace("30 dias", secret)]]];
    await e.say("põe a capa e o desconto", dm.id);
    const mine = await e.rows();
    expect(mine).toHaveLength(2);
    expect(cards(mine)).toBe(1);

    // Meanwhile the group works on the same document: its own card, and no word of the private one.
    e.next.copy = [[[replace("R$ 10 mil", "R$ 12 mil")]]];
    await e.say("@copy ajusta o valor");
    const all = await e.rows();
    expect(cards(all)).toBe(2);
    const link = { documentId: DOC_ID, tabId: "t.0", channelId: f.general.id };
    const inGroup = await googleDocByLink(e.deps, e.who, link);
    expect([inGroup.state, inGroup.marks]).toEqual(["pending", 1]);
    const heard = async () => {
      const { requests } = await googleDocRequests(e.deps, e.who, e.place);
      const messages = await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, f.general.id));
      return JSON.stringify([requests, messages]);
    };
    expect(await heard()).not.toContain("Desconto");
    expect(await heard()).not.toContain("capa.png");

    // Approved at the same moment from both places: every change lands, none over another.
    await e.decide(
      all.map((r) => r.id),
      "approve",
    );
    expect(e.lines()).toEqual(["Proposta", PICTURE, "Valor: R$ 12 mil por mês.", `Prazo: ${secret}.`, "Fim."]);
    expect(await heard()).not.toContain("Desconto");
    expect(await heard()).not.toContain("capa.png");

    const put = mine.find((r) => r.preview?.changes[0]?.image);
    const undone = await undoGoogleDocEdit(e.deps, { ...e.who, approvalId: put?.id as string });
    expect(undone.state).toBe("undone");
    expect(e.lines()).toEqual(["Proposta", "Valor: R$ 12 mil por mês.", `Prazo: ${secret}.`, "Fim."]);
  });
});

test("Google's answer without the picture's id: it is read from the document, and the undo still finds it", async () => {
  const e = await open();
  e.state.replies = false;
  e.next.dev = [[[picture(e.file.id, "Proposta")]]];
  await e.say("@dev põe a capa");
  const [row] = await e.rows();
  await e.decide([row?.id as string], "approve");
  e.writes((l) => ["Antes", ...l]);
  await undoGoogleDocEdit(e.deps, { ...e.who, approvalId: row?.id as string });
  expect(e.lines()).toEqual(["Antes", ...START]);
});

test("edits approved together run one at a time, each on the document the last one left", async () => {
  const e = await open(Array.from({ length: 8 }, (_, i) => `Linha ${i}.`));
  e.next.dev = [Array.from({ length: 4 }, (_, i) => [replace(`Linha ${i}`, `Dev ${i}`)])];
  e.next.copy = [Array.from({ length: 4 }, (_, i) => [replace(`Linha ${i + 4}`, `Copy ${i + 4}`)])];
  await e.say("@dev e @copy ajustem tudo");
  const asked = await e.rows();
  expect([asked.length, cards(asked)]).toEqual([8, 1]);
  await e.decide(
    asked.map((r) => r.id),
    "approve",
  );
  expect(e.lines()).toEqual(Array.from({ length: 8 }, (_, i) => `${i < 4 ? "Dev" : "Copy"} ${i}.`));
  expect(e.state.updates.map((u) => u.writeControl?.requiredRevisionId)).toEqual(
    Array.from({ length: 8 }, (_, i) => `rev-${i + 1}`),
  );
});

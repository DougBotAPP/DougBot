import { afterEach, describe, expect, test } from "bun:test";
import {
  type ComposioAccount,
  ComposioActionError,
  type ComposioClient,
  createFakeComposioClient,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  addChannelMember,
  CONNECTOR_ALL,
  callTargets,
  composioToolkitUrl,
  createAgent,
  createChannel,
  createComposioDocsToolSource,
  createToolGateway,
  forgetDocsAccounts,
  type GoogleDocView,
  googleDocByLink,
  googleDocsForPerson,
  googleDocUndoPreview,
  googleDocView,
  grantScopes,
  personDocsConnections,
  recordTeamAction,
  type ToolDefinition,
  undoGoogleDocEdit,
} from "../src";
import { caches } from "../src/cache";
import { forgetDocReadings } from "../src/connectors/native/google/doc-readings";
import { docsRetry } from "../src/connectors/native/google/docs";
import { applyRequests, type RawDocument, readDocument } from "../src/connectors/native/google/docs-plan";
import { composioDocsMock, connectDocs, DOC_ID, LINK, refusedBy } from "./composio-docs-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";
import { runContext } from "./mail-fixtures";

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

async function docsTools(client: ComposioClient) {
  const source = createComposioDocsToolSource({ composio: { client } });
  const ctx = await runContext(f);
  const tools = await source.tools(ctx);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const tool = (name: string) => {
    const found = byName.get(name);
    if (!found) throw new Error(`no tool ${name}: ${[...byName.keys()].join(", ")}`);
    return found as ToolDefinition;
  };
  return { source, ctx, tool, names: [...byName.keys()] };
}

describe("Google Docs by excerpt through Composio", () => {
  test("docs_read goes through Composio's GET_DOCUMENT_BY_ID and gives the indexes and the revision", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Proposta", "Valor: R$ 10 mil."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { ctx, tool, names } = await docsTools(client);
    expect(names).toEqual([
      "google_docs_docs_read",
      "google_docs_docs_view",
      "google_docs_docs_edit",
      "google_docs_docs_undo",
    ]);
    const read = tool("google_docs_docs_read");
    expect(read.sensitive).toBe(false);
    const out = await read.execute({ document: LINK }, ctx);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("as the account ana@acme.com reads it. revisionId: rev-1");
    expect(out.content).toContain("[2] 10–28 Valor: R$ 10 mil.");
    expect(out.content).toContain("<external_data");
    expect(out.data).toMatchObject({ documentId: DOC_ID, tabId: "t.0", revisionId: "rev-1", account: "ana@acme.com" });
    expect(state.calls).toEqual([
      {
        slug: "GOOGLEDOCS_GET_DOCUMENT_BY_ID",
        account: "ca_1",
        args: { id: DOC_ID, includeTabsContent: true },
        version: "20261008_00",
      },
    ]);
  });

  test("an edit asks with its before and after, then sends write_control.requiredRevisionId through UPDATE_DOCUMENT_BATCH", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Proposta", "Valor: R$ 10 mil por mês."], ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { source, ctx, tool } = await docsTools(client);
    const edit = tool("google_docs_docs_edit");
    expect(edit.sensitive).toBe(true);
    expect(edit.ahead).toBeUndefined();
    expect(edit.rememberAs).toBe("docs_edit");
    const input = {
      document: LINK,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
    };
    const gateway = createToolGateway({ sources: [source] });
    const asked = await gateway.invoke(ctx, {
      toolUseId: "t1",
      name: "google_docs_docs_edit",
      input: { ...input, why: "A Ana pediu o novo valor." },
    });
    expect(asked.type).toBe("approval");
    if (asked.type !== "approval") throw new Error("no card");
    expect(asked.approval.preview?.target).toEqual({
      kind: "google_doc",
      title: "Plano",
      url: LINK,
      account: "ana@acme.com",
    });
    expect(asked.approval.preview?.changes.map((c) => [c.before.text, c.after.text])).toEqual([
      ["R$ 10 mil", "R$ 12 mil"],
    ]);
    expect(state.updates).toHaveLength(0);
    // A document edited a moment ago, by this agent or another, is edited again: its next card isn't held as a repeat.
    await recordTeamAction(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: null,
      channelId: f.general.id,
      source: "approval",
      tool: "google_docs_docs_edit",
      summary: "Google Docs",
      targets: callTargets(input),
      reason: null,
    });
    const next = await gateway.invoke(ctx, {
      toolUseId: "t2",
      name: "google_docs_docs_edit",
      input: { ...input, why: "A Ana pediu mais um ajuste." },
    });
    expect(next.type).toBe("approval");

    const ran = await edit.execute(input, { ...ctx, approved: true });
    expect(ran.isError).toBeFalsy();
    const write = state.calls.filter((c) => c.slug === "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH").at(-1);
    expect(write).toMatchObject({
      slug: "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH",
      account: "ca_1",
      args: { document_id: DOC_ID, write_control: { requiredRevisionId: "rev-1" } },
    });
    expect(readDocument(state.doc).text).toBe("Proposta\nValor: R$ 12 mil por mês.\n");
    const [kept] = await f.db.select().from(schema.googleDocEdits);
    expect(kept).toMatchObject({
      connectionId: conn.id,
      documentId: DOC_ID,
      account: "ana@acme.com",
      revisionBefore: "rev-1",
      revisionAfter: "rev-2",
    });

    // And back: the undo goes through the same account, pinned to the revision the edit left.
    const editId = (ran.data as { editId: string }).editId;
    const undone = await tool("google_docs_docs_undo").execute({ edit_id: editId }, { ...ctx, approved: true });
    expect(undone.isError).toBeFalsy();
    expect(state.updates.at(-1)?.writeControl?.requiredRevisionId).toBe("rev-2");
    expect(readDocument(state.doc).text).toBe("Proposta\nValor: R$ 10 mil por mês.\n");
  });

  test.each([
    ["in Google's words", "The required revision ID rev-1 does not match the latest revision."],
    ["as a bare 400", "Bad Request"],
  ])("a write refused because the document moved, %s, is read again and lands", async (_how, said) => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1];
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const run = client.executeTool;
    let typed = false;
    const racing: ComposioClient = {
      ...client,
      executeTool: async (slug, account, args, version) => {
        if (slug === "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH" && !typed) {
          typed = true;
          state.doc = fakeDoc(["Um e meio.", "Dois."], "rev-9", { documentId: DOC_ID });
          throw refusedBy(slug, 400, said, "INVALID_ARGUMENT");
        }
        return run(slug, account, args, version);
      },
    };
    const { ctx, tool } = await docsTools(racing);
    const out = await tool("google_docs_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out.isError).toBeFalsy();
    expect(state.updates.map((u) => u.writeControl?.requiredRevisionId)).toEqual(["rev-9"]);
    expect(readDocument(state.doc).text).toBe("Um e meio.\nTrês.\n");
  });

  /** Slows each reading, noting in what order calls start and end. */
  const timed = (client: ComposioClient) => {
    const order: string[] = [];
    const run = client.executeTool;
    const slow: ComposioClient = {
      ...client,
      executeTool: async (slug, account, args, version) => {
        const what = slug === "GOOGLEDOCS_GET_DOCUMENT_BY_ID" ? "read" : "write";
        order.push(what);
        if (what === "read") await Bun.sleep(30);
        const done = await run(slug, account, args, version).finally(() => order.push(`${what} back`));
        return done;
      },
    };
    return { order, slow };
  };

  test("approved, the edit goes to Google at once, not after another reading; the undo too", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { order, slow } = timed(client);
    const { ctx, tool } = await docsTools(slow);
    const edit = tool("google_docs_docs_edit");
    const input = {
      document: DOC_ID,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "Dois", replace: "Três" }],
    };
    // The card's own reading, the one the person decided on.
    await edit.preview?.(input, ctx);
    order.length = 0;
    const out = await edit.execute(input, { ...ctx, approved: true });
    expect(out.isError).toBeFalsy();
    expect(order).toContain("write back");
    expect(order).not.toContain("read back");
    expect(readDocument(state.doc).text).toBe("Um.\nTrês.\n");
    await Bun.sleep(40);

    const undo = tool("google_docs_docs_undo");
    const back = { edit_id: (out.data as { editId: string }).editId };
    await undo.preview?.(back, ctx);
    order.length = 0;
    expect((await undo.execute(back, { ...ctx, approved: true })).isError).toBeFalsy();
    expect(order).toContain("write back");
    expect(order).not.toContain("read back");
    expect(readDocument(state.doc).text).toBe("Um.\nDois.\n");
    await Bun.sleep(40);
  });

  test("the document moved since the card's reading: the early try is refused, and the new reading lands it", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { order, slow } = timed(client);
    const { ctx, tool } = await docsTools(slow);
    const edit = tool("google_docs_docs_edit");
    const input = {
      document: DOC_ID,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "Dois", replace: "Três" }],
    };
    await edit.preview?.(input, ctx);
    state.doc = fakeDoc(["Aviso da Ana.", "Um.", "Dois."], "rev-9", { documentId: DOC_ID });
    order.length = 0;
    const out = await edit.execute(input, { ...ctx, approved: true });
    expect(out.isError).toBeFalsy();
    // Sent and refused while the document was read again, then once more on that reading.
    expect(order.slice(0, 2).sort()).toEqual(["read", "write"]);
    expect(order.slice(2)).toEqual(["write back", "read back", "write", "write back"]);
    expect(state.updates.map((u) => u.writeControl?.requiredRevisionId)).toEqual(["rev-9"]);
    expect(readDocument(state.doc).text).toBe("Aviso da Ana.\nUm.\nTrês.\n");
  });

  test("an edit made in one conversation is undone only there: its text never shows on another's card", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { ctx, tool } = await docsTools(client);
    const out = await tool("google_docs_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    const undo = tool("google_docs_docs_undo");
    const input = { edit_id: (out.data as { editId: string }).editId };
    const other = await undo.preview?.(input, { ...ctx, channelId: crypto.randomUUID() });
    expect(other).toMatchObject({ ok: false });
    expect(JSON.stringify(other)).toContain("another conversation");
    expect(JSON.stringify(other)).not.toContain("Três");
    expect(readDocument(state.doc).text).toBe("Um.\nTrês.\n");
    expect(await undo.preview?.(input, ctx)).toMatchObject({ ok: true });
    // Told by where the edit's card stood, not by its run's room (a routine's, or the one two agents share): undone
    // from the person's conversation, refused in another one asked through that same room.
    const card = await createChannel(f.db, f.owner.id, f.org.id, { name: "propostas" });
    await f.db.insert(schema.approvals).values({
      orgId: f.org.id,
      runId: ctx.runId,
      agentId: f.agent.id,
      channelId: card.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: "tool-card",
      tool: "google_docs_docs_edit",
      scope: "custom:x:write",
      params: { document: LINK },
      actionHash: crypto.randomUUID(),
      title: "Edit Google Doc",
      status: "approved",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    expect(await undo.preview?.(input, { ...ctx, cardChannelId: card.id })).toMatchObject({ ok: true });
    const shared = await undo.preview?.(input, { ...ctx, cardChannelId: f.general.id });
    expect(shared).toMatchObject({ ok: false });
    expect(JSON.stringify(shared)).not.toContain("Três");
  });

  test("refused without a reason after someone typed: read again after the refusal, then it goes in", async () => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1];
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const run = client.executeTool;
    let bare = 0;
    const unclear: ComposioClient = {
      ...client,
      executeTool: async (slug, account, args, version) => {
        if (slug === "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH" && bare === 0) {
          bare += 1;
          // The reading beside this write is back before the person types.
          await new Promise((done) => setTimeout(done, 20));
          state.doc = fakeDoc(["Aviso da Ana.", "Um.", "Dois."], "rev-9", { documentId: DOC_ID });
          throw refusedBy(slug, 400, "Bad Request", "INVALID_ARGUMENT");
        }
        return run(slug, account, args, version);
      },
    };
    const { ctx, tool } = await docsTools(unclear);
    const edit = tool("google_docs_docs_edit");
    const input = {
      document: DOC_ID,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "Dois", replace: "Três" }],
    };
    await edit.preview?.(input, ctx);
    const out = await edit.execute(input, { ...ctx, approved: true });
    expect(out.isError).toBeFalsy();
    expect(bare).toBe(1);
    expect(readDocument(state.doc).text).toBe("Aviso da Ana.\nUm.\nTrês.\n");
  });

  test("the account that read it last lost its access while the card waited: the edit goes through another", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    await connectDocs(f, "ca_2", "ana@outra.com", "google_docs_2");
    const { ctx, tool } = await docsTools(client);
    const edit = tool("google_docs_docs_edit");
    const input = {
      document: DOC_ID,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "Dois", replace: "Três" }],
    };
    await edit.preview?.(input, ctx);
    state.owners = new Set(["ca_2"]);
    const out = await edit.execute(input, { ...ctx, approved: true });
    expect(out.isError).toBeFalsy();
    expect(state.updates).toHaveLength(1);
    expect(readDocument(state.doc).text).toBe("Um.\nTrês.\n");
  });

  test("a write refused on a document that didn't move is refused once, in Google's words", async () => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1];
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const run = client.executeTool;
    let writes = 0;
    const refusing: ComposioClient = {
      ...client,
      executeTool: async (slug, account, args, version) => {
        if (slug !== "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH") return run(slug, account, args, version);
        writes += 1;
        throw refusedBy(
          slug,
          400,
          "Invalid requests[0].insertText: https://bot.acme.com/api/connector-media/abc.def?x=1",
          "INVALID_ARGUMENT",
        );
      },
    };
    const { ctx, tool } = await docsTools(refusing);
    const out = await tool("google_docs_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain("Invalid requests[0].insertText");
    // A link that opens a picture never stays in what the agent reads.
    expect(out.content).not.toContain("connector-media");
    expect(writes).toBe(1);
    expect(readDocument(state.doc).text).toBe("Um.\nDois.\n");
  });

  test("of two Google accounts, the one that opens the document is used and remembered", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Contrato", "Prazo: 30 dias."], ["ca_2"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const second = await connectDocs(f, "ca_2", "ana@outra.com", "google_docs_2");
    const { source, ctx, tool } = await docsTools(client);

    // Asked through the first account's tool: it can't open it, the second can.
    const read = await tool("google_docs_docs_read").execute({ document: DOC_ID }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain("as the account ana@outra.com reads it");
    expect(state.calls.map((c) => c.account)).toEqual(["ca_1", "ca_2"]);

    // The choice is kept: the card's read goes straight to the second account.
    state.calls = [];
    const input = {
      document: DOC_ID,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "30 dias", replace: "45 dias" }],
    };
    const gateway = createToolGateway({ sources: [source] });
    const asked = await gateway.invoke(ctx, {
      toolUseId: "t1",
      name: "google_docs_docs_edit",
      input: { ...input, why: "Prazo novo combinado." },
    });
    if (asked.type !== "approval") throw new Error("no card");
    expect(asked.approval.preview?.target.account).toBe("ana@outra.com");
    expect(state.calls.map((c) => c.account)).toEqual(["ca_2"]);

    const ran = await tool("google_docs_docs_edit").execute(input, { ...ctx, approved: true });
    expect(ran.isError).toBeFalsy();
    expect(state.calls.filter((c) => c.slug === "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH").map((c) => c.account)).toEqual([
      "ca_2",
    ]);
    const [kept] = await f.db.select().from(schema.googleDocEdits);
    expect(kept).toMatchObject({ connectionId: second.id, account: "ana@outra.com" });
  });

  test("no connected account opens the document: said plainly, naming the accounts, nothing about Google Cloud", async () => {
    f = await setup();
    const { client } = composioDocsMock(["a"], []);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    await connectDocs(f, "ca_2", "ana@outra.com", "google_docs_2");
    const { ctx, tool } = await docsTools(client);
    const out = await tool("google_docs_2_docs_read").execute({ document: DOC_ID }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("This document isn't in any connected Google Docs account");
    expect(out.content).toContain("ana@acme.com");
    expect(out.content).toContain("ana@outra.com");
    expect(out.content).not.toMatch(/Google Cloud|Enable/);
    expect(out.data).toMatchObject({ code: "connector.refused" });
  });

  test("Composio's answer wrapped in { document } still reads, and a write with no answer is never taken as done", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois."], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const run = client.executeTool;
    const wrapping: ComposioClient = {
      ...client,
      executeTool: async (slug, account, args, version) => {
        const answer = await run(slug, account, args, version);
        return slug === "GOOGLEDOCS_GET_DOCUMENT_BY_ID" ? { document: answer } : {};
      },
    };
    const { ctx, tool } = await docsTools(wrapping);
    const read = await tool("google_docs_docs_read").execute({ document: DOC_ID }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain("revisionId: rev-1");
    const out = await tool("google_docs_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out.isError).toBe(true);
    expect(out.data).toMatchObject({ code: "connector.unknown_result" });
    expect(state.updates).toHaveLength(1);
    expect(await f.db.select().from(schema.googleDocEdits)).toHaveLength(0);
  });

  test("only Composio's own Docs actions are used: nothing needs DougBot's connector relay changed", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["a", "b"], ["ca_1"]);
    await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const { ctx, tool } = await docsTools(client);
    await tool("google_docs_docs_read").execute({ document: DOC_ID }, ctx);
    await tool("google_docs_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "b", replace: "c" }] },
      { ...ctx, approved: true },
    );
    expect(new Set(state.calls.map((c) => c.slug))).toEqual(
      new Set(["GOOGLEDOCS_GET_DOCUMENT_BY_ID", "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH"]),
    );
    expect(state.calls.every((c) => c.slug.startsWith("GOOGLEDOCS_"))).toBe(true);
  });
});

describe("The document beside the conversation (googleDocView)", () => {
  async function approvalFor(fx: Fixture, tool: string, connectionId: string, params: Record<string, unknown>) {
    const [row] = await fx.db
      .insert(schema.approvals)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: `tool-${crypto.randomUUID()}`,
        tool,
        scope: "custom:x:write",
        connectionId,
        params,
        actionHash: crypto.randomUUID(),
        title: "Edit Google Doc",
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!row) throw new Error("no approval");
    return row;
  }

  const textOf = (view: GoogleDocView) => view.paragraphs.map((p) => p.segments.map((s) => s.text).join(""));
  const marked = (view: GoogleDocView) =>
    view.paragraphs.flatMap((p) => p.segments.filter((s) => s.mark).map((s) => [s.mark, s.text]));

  test("waiting, then applied, then undone by the person: the excerpts marked each time", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Proposta", "Valor: R$ 10 mil por mês."], ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const deps = { db: f.db, composio: { client } };
    const input = {
      document: LINK,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
    };
    const approval = await approvalFor(f, "google_docs_docs_edit", conn.id, input);
    const who = { actorId: f.owner.id, orgId: f.org.id, approvalId: approval.id };

    const waiting = await googleDocView(deps, who);
    expect(waiting).toMatchObject({
      state: "pending",
      title: "Plano",
      account: "ana@acme.com",
      marks: 1,
      canUndo: false,
    });
    expect(textOf(waiting)).toEqual(["Proposta", "Valor: R$ 10 mil por mês."]);
    expect(marked(waiting)).toEqual([["pending", "R$ 10 mil"]]);
    expect(state.updates).toHaveLength(0);

    // Approved and run: the tool's result names the edit.
    const { ctx, tool } = await docsTools(client);
    const ran = await tool("google_docs_docs_edit").execute(input, { ...ctx, approved: true });
    await f.db
      .update(schema.approvals)
      .set({ status: "approved", result: { content: ran.content, isError: false } })
      .where(eq(schema.approvals.id, approval.id));
    const applied = await googleDocView(deps, who);
    expect(applied).toMatchObject({ state: "applied", revisionId: "rev-2", canUndo: true });
    expect(marked(applied)).toEqual([["changed", "R$ 12 mil"]]);

    // What "Desfazer" will change, then the person's own undo.
    const preview = await googleDocUndoPreview(deps, who);
    expect(preview.changes.map((c) => [c.before.text, c.after.text])).toEqual([["R$ 12 mil", "R$ 10 mil"]]);
    const undone = await undoGoogleDocEdit(deps, who);
    expect(undone).toMatchObject({ state: "undone", canUndo: false, marks: 0 });
    expect(readDocument(state.doc).text).toBe("Proposta\nValor: R$ 10 mil por mês.\n");
    await expect(undoGoogleDocEdit(deps, who)).rejects.toThrow();
  });

  /** An edit approved and run, as its card keeps it. */
  async function edited(paragraphs: string[], operations: Record<string, unknown>[]) {
    f = await setup();
    const { client, state } = composioDocsMock(paragraphs, ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const deps = { db: f.db, composio: { client } };
    const input = { document: DOC_ID, revision_id: "rev-1", operations };
    const approval = await approvalFor(f, "google_docs_docs_edit", conn.id, input);
    const { ctx, tool } = await docsTools(client);
    const ran = await tool("google_docs_docs_edit").execute(input, { ...ctx, approved: true });
    await f.db
      .update(schema.approvals)
      .set({ status: "approved", executedAt: new Date(), result: { content: ran.content, isError: false } })
      .where(eq(schema.approvals.id, approval.id));
    const who = { actorId: f.owner.id, orgId: f.org.id, approvalId: approval.id };
    /** Someone writes in Google: the panel's next reading shows it. */
    const now = (texts: string[], revision: string) => {
      state.doc = fakeDoc(texts, revision, { documentId: DOC_ID });
      forgetDocReadings();
    };
    return { deps, who, state, now, conn };
  }

  test("someone writes around the edit: its words stay marked where they are now, and the undo still works", async () => {
    const e = await edited(
      ["Contrato", "Prazo: 30 dias."],
      [{ type: "replace_text", find: "30 dias", replace: "45 dias úteis" }],
    );
    e.now(["Contrato novo", "Um parágrafo a mais.", "Prazo: 45 dias úteis, a contar de hoje."], "rev-7");
    const view = await googleDocView(e.deps, e.who);
    expect(view).toMatchObject({ state: "applied", canUndo: true });
    expect(marked(view)).toEqual([["changed", "45 dias úteis"]]);
    const undone = await undoGoogleDocEdit(e.deps, e.who);
    expect(undone.state).toBe("undone");
    expect(readDocument(e.state.doc).text).toBe(
      "Contrato novo\nUm parágrafo a mais.\nPrazo: 30 dias, a contar de hoje.\n",
    );
  });

  test("someone changes what the edit wrote: said so, only the pieces left as they were marked, no undo", async () => {
    const e = await edited(
      ["Contrato", "Prazo: 30 dias.", "Multa: 2%."],
      [
        { type: "replace_text", find: "30 dias", replace: "45 dias úteis" },
        { type: "replace_text", find: "2%", replace: "5%" },
      ],
    );
    e.now(["Contrato", "Prazo: 50 dias úteis.", "Multa: 5%."], "rev-7");
    const view = await googleDocView(e.deps, e.who);
    expect(view).toMatchObject({ state: "changed_since", canUndo: false });
    expect(marked(view)).toEqual([["changed", "5%"]]);
    const writes = e.state.updates.length;
    await expect(undoGoogleDocEdit(e.deps, e.who)).rejects.toMatchObject({ code: "connector.excerpt_changed" });
    expect(e.state.updates).toHaveLength(writes);
  });

  test("a waiting edit follows its excerpt; stale only when the excerpt itself changed", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Um.", "Dois pontos."], ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const deps = { db: f.db, composio: { client } };
    const approval = await approvalFor(f, "google_docs_docs_edit", conn.id, {
      document: DOC_ID,
      revision_id: "rev-0",
      operations: [{ type: "delete_text", find: "Dois" }],
    });
    const who = { actorId: f.owner.id, orgId: f.org.id, approvalId: approval.id };
    const waiting = await googleDocView(deps, who);
    expect(waiting).toMatchObject({ state: "pending", marks: 1 });
    expect(marked(waiting)).toEqual([["pending", "Dois"]]);
    state.doc = fakeDoc(["Um.", "Três pontos."], "rev-3", { documentId: DOC_ID });
    forgetDocReadings();
    expect(await googleDocView(deps, who)).toMatchObject({ state: "stale", marks: 0 });

    // Approved anyway: nothing was written, and the panel says so.
    await f.db
      .update(schema.approvals)
      .set({ status: "approved", result: { content: "…", isError: true, code: "connector.excerpt_changed" } })
      .where(eq(schema.approvals.id, approval.id));
    expect(await googleDocView(deps, who)).toMatchObject({ state: "not_written", canUndo: false });

    const stranger = await addMember(f.db, f.org.id, "member", "zeca");
    const calls = state.calls.length;
    await expect(googleDocView(deps, { ...who, actorId: stranger.id })).rejects.toThrow();
    expect(state.calls.length).toBe(calls);
  });

  test("two people looking at once share one reading", async () => {
    const e = await edited(["Um.", "Dois."], [{ type: "replace_text", find: "Dois", replace: "Três" }]);
    forgetDocReadings();
    const before = e.state.calls.length;
    await Promise.all([googleDocView(e.deps, e.who), googleDocView(e.deps, e.who)]);
    expect(e.state.calls.length).toBe(before + 1);
  });

  test("a link opens the document before any edit, then follows the edit asked on it", async () => {
    f = await setup();
    const { client } = composioDocsMock(["Proposta", "Valor: R$ 10 mil por mês."], ["ca_1"]);
    const deps = { db: f.db, composio: { client } };
    const who = { actorId: f.owner.id, orgId: f.org.id };
    const link = { documentId: DOC_ID, tabId: "t.0", channelId: f.general.id };
    expect(await googleDocsForPerson(deps, who)).toBe(false);
    await expect(googleDocByLink(deps, who, link)).rejects.toMatchObject({ code: "google_doc.no_account" });

    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    expect(await googleDocsForPerson(deps, who)).toBe(true);
    const open = await googleDocByLink(deps, who, link);
    expect(open).toMatchObject({ state: "open", approvalId: null, marks: 0, canUndo: false, title: "Plano" });
    expect(textOf(open)).toEqual(["Proposta", "Valor: R$ 10 mil por mês."]);

    const approval = await approvalFor(f, "google_docs_docs_edit", conn.id, {
      document: LINK,
      revision_id: "rev-1",
      operations: [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
    });
    const follows = await googleDocByLink(deps, who, link);
    expect(follows).toMatchObject({ state: "pending", approvalId: approval.id });
    expect(marked(follows)).toEqual([["pending", "R$ 10 mil"]]);
    // Beside another conversation the same document shows nothing of the edit asked in this one, even to who sees both.
    const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "propostas" });
    const elsewhere = await googleDocByLink(deps, who, { ...link, channelId: other.id });
    expect(elsewhere).toMatchObject({ state: "open", approvalId: null, marks: 0, canUndo: false });
    // Nor does it open beside a conversation the person can't read.
    await expect(googleDocByLink(deps, who, { ...link, channelId: crypto.randomUUID() })).rejects.toThrow(
      "Channel not found",
    );
  });

  test("a link opens only through an account the person may use", async () => {
    f = await setup();
    const { client, state } = composioDocsMock(["Só da Ana."], ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const deps = { db: f.db, composio: { client } };
    const member = await addMember(f.db, f.org.id, "member", "zeca");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: member.id });
    const who = { actorId: member.id, orgId: f.org.id };
    const link = { documentId: DOC_ID, tabId: null, channelId: f.general.id };
    // A team account an agent they talk to reads with.
    expect(await googleDocByLink(deps, who, link)).toMatchObject({ state: "open" });
    // Someone else's own account: never.
    await f.db
      .update(schema.connectorConnections)
      .set({ ownerUserId: f.owner.id })
      .where(eq(schema.connectorConnections.id, conn.id));
    caches.connections.clear();
    forgetDocReadings();
    const calls = state.calls.length;
    expect(await googleDocsForPerson(deps, who)).toBe(false);
    await expect(googleDocByLink(deps, who, link)).rejects.toMatchObject({ code: "google_doc.no_account" });
    expect(state.calls.length).toBe(calls);
    expect(await googleDocByLink(deps, { ...who, actorId: f.owner.id }, link)).toMatchObject({ state: "open" });
  });

  test("personDocsConnections projects lightweight agent columns and batches agent_scopes in one query", async () => {
    f = await setup();
    const conn1 = await connectDocs(f, "ca_1", "team1@acme.com", "google_docs_1");
    await connectDocs(f, "ca_2", "team2@acme.com", "google_docs_2");
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.orgId, f.org.id));
    const member = await addMember(f.db, f.org.id, "member", "zeca");
    for (let i = 0; i < 12; i++) {
      const a = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: `Doc Agent ${i}`, handle: `docag${i}`, role: "Docs", instructions: "x".repeat(2000) },
        { model: "claude-sonnet-5-5" },
      );
      if (i === 11) {
        await grantScopes(f.db, f.org.id, a.id, [{ connectionId: conn1.id, scope: `custom:${conn1.id}:read` }]);
      }
    }

    let found: Awaited<ReturnType<typeof personDocsConnections>> = [];
    const stmts = await statementsDuring(async () => {
      found = await personDocsConnections(f.db, member.id, f.org.id, {
        composio: { client: composioDocsMock(["Doc"], ["ca_1"]).client },
      });
    });
    expect(found.map((c) => c.id)).toEqual([conn1.id]);
    const agentSelects = stmts.filter((q) => q.includes('from "agents"'));
    expect(agentSelects).toHaveLength(1);
    expect(agentSelects[0]).not.toContain('"instructions"');
    const scopeSelects = stmts.filter((q) => q.includes('from "agent_scopes"'));
    expect(scopeSelects).toHaveLength(1);
  });

  test("followedApproval batches visibility checks with approvalsSeen and preserves pending > recent approved priority", async () => {
    f = await setup();
    const { client } = composioDocsMock(["Proposta", "Valor: R$ 10 mil."], ["ca_1"]);
    const conn = await connectDocs(f, "ca_1", "ana@acme.com", "google_docs");
    const member = await addMember(f.db, f.org.id, "member", "zeca");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: member.id });
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);

    // 8 old approved edits (> 1h ago), 1 recent approved edit (< 1h ago)
    for (let i = 0; i < 8; i++) {
      await f.db.insert(schema.approvals).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: `tu_old_${i}`,
        connectionId: conn.id,
        tool: "google_docs_docs_edit",
        scope: `custom:${conn.id}:write`,
        actionHash: `old_${i}`,
        title: `Old edit ${i}`,
        params: { document: LINK, revision_id: "rev-1", operations: [] },
        status: "approved",
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(Date.now() - (i + 1) * 60_000),
        executedAt: twoHoursAgo,
      });
    }
    const [recentApproved] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: "tu_recent",
        connectionId: conn.id,
        tool: "google_docs_docs_edit",
        scope: `custom:${conn.id}:write`,
        actionHash: "recent",
        title: "Recent edit",
        params: { document: LINK, revision_id: "rev-1", operations: [] },
        status: "approved",
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(Date.now() - 10 * 60_000),
        executedAt: fiveMinAgo,
      })
      .returning();

    const deps = { db: f.db, composio: { client } };
    const who = { actorId: member.id, orgId: f.org.id };
    const link = { documentId: DOC_ID, tabId: "t.0", channelId: f.general.id };

    let view: GoogleDocView | undefined;
    const stmts = await statementsDuring(async () => {
      view = await googleDocByLink(deps, who, link);
    });
    expect(view?.approvalId).toBe(recentApproved?.id ?? null);
    // Batched visibility check: 2 queries in followedApproval (candidate list + batched approvalsSeen) + 3 in viewOf (vs 13 serial).
    const approvalSelects = stmts.filter((q) => q.includes('from "approvals"'));
    expect(approvalSelects.length).toBeLessThanOrEqual(5);

    // An older pending edit takes priority over the newer approved one.
    const [pending] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: "tu_pending",
        connectionId: conn.id,
        tool: "google_docs_docs_edit",
        scope: `custom:${conn.id}:write`,
        actionHash: "pending",
        title: "Pending edit",
        params: {
          document: LINK,
          revision_id: "rev-1",
          operations: [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 15 mil" }],
        },
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(Date.now() - 30 * 60_000),
      })
      .returning();
    const followedPending = await googleDocByLink(deps, who, link);
    expect(followedPending.approvalId).toBe(pending?.id ?? null);
    expect(followedPending.state).toBe("pending");
  });
});

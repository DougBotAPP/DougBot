import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  CONNECTOR_ALL,
  type ConnectorDeps,
  completeOAuth,
  createNativeConnectorToolSource,
  createToolGateway,
  grantScopes,
  type OAuthApps,
  startOAuth,
  type ToolDefinition,
} from "../src";
import { docsRetry } from "../src/connectors/native/google/docs";
import { applyRequests, type RawDocument, readDocument } from "../src/connectors/native/google/docs-plan";
import { type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
const pauses = docsRetry.pausesMs;
afterEach(async () => {
  docsRetry.pausesMs = pauses;
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

const OAUTH_APPS: OAuthApps = {
  "google-workspace": { clientId: "goog-client-id", clientSecret: "goog-client-secret", bundles: ["drive"] },
};
const DOC_ID = "1DocAbcdefghij";
const SCOPES =
  "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.modify";

interface DocsState {
  doc: RawDocument;
  revision: number;
  /** Each `batchUpdate` body Google received. */
  /** Each batch Google applied, and every one sent, refused ones too. */
  updates: { requests: Record<string, unknown>[]; writeControl?: { requiredRevisionId?: string } }[];
  sent: DocsState["updates"];
  /** What the next `documents.get` answers instead of the document (an API turned off, no access). */
  refuse: { status: number; body: unknown } | null;
  email: string;
  sub: string;
}

/** Google, as far as these tools reach it: the sign-in, and one document that changes only through batchUpdate. */
function googleDocsMock(paragraphs: string[]) {
  const state: DocsState = {
    doc: fakeDoc(paragraphs, "rev-1", { documentId: DOC_ID }),
    revision: 1,
    updates: [],
    sent: [],
    refuse: null,
    email: "ana@acme.com",
    sub: "google-sub-1",
  };
  const http = (async (inputUrl: string | URL, init?: RequestInit) => {
    const url = String(inputUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "ya29.x", refresh_token: "1//r", expires_in: 3600, scope: SCOPES });
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      return Response.json({ id: state.sub, email: state.email });
    }
    if (url.startsWith(`https://docs.googleapis.com/v1/documents/${DOC_ID}:batchUpdate`) && method === "POST") {
      const body = JSON.parse(String(init?.body)) as DocsState["updates"][number];
      state.sent.push(body);
      if (body.writeControl?.requiredRevisionId !== state.doc.revisionId) {
        return Response.json(
          {
            error: {
              code: 400,
              message: `The document's revision does not match the required revision ID ${body.writeControl?.requiredRevisionId}.`,
              status: "INVALID_ARGUMENT",
            },
          },
          { status: 400 },
        );
      }
      state.updates.push(body);
      const text = applyRequests(readDocument(state.doc), body.requests)
        .filter((c) => c !== null)
        .join("");
      state.revision += 1;
      state.doc = fakeDoc(text.split("\n").slice(0, -1), `rev-${state.revision}`, { documentId: DOC_ID });
      return Response.json({
        documentId: DOC_ID,
        replies: [],
        writeControl: { requiredRevisionId: state.doc.revisionId },
      });
    }
    if (url.startsWith(`https://docs.googleapis.com/v1/documents/${DOC_ID}?`)) {
      if (state.refuse) return Response.json(state.refuse.body, { status: state.refuse.status });
      return Response.json(state.doc);
    }
    if (url.startsWith("https://docs.googleapis.com/v1/documents/")) {
      return Response.json(
        { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } },
        { status: 404 },
      );
    }
    return new Response(`Unhandled mock URL: ${method} ${url}`, { status: 404 });
  }) as unknown as typeof fetch;
  /** Someone else edits the document in Google: a new revision. */
  const editElsewhere = (paragraphs: string[]) => {
    state.revision += 1;
    state.doc = fakeDoc(paragraphs, `rev-${state.revision}`, { documentId: DOC_ID });
  };
  return { http, state, editElsewhere };
}

function deps(fx: Fixture, http: typeof fetch): ConnectorDeps {
  return {
    db: fx.db,
    keyWrappers: [fx.keyWrapper],
    publicUrl: "https://chat.example.com",
    oauthApps: OAUTH_APPS,
    http,
  };
}

async function connect(fx: Fixture, http: typeof fetch, personal = false) {
  const d = deps(fx, http);
  const started = await startOAuth(d, fx.owner.id, fx.org.id, "google-workspace", {
    returnTo: "/settings/connectors",
    bundles: ["drive"],
    ...(personal ? { personal: true } : {}),
  });
  const stateParam = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
  const done = await completeOAuth(d, { id: fx.owner.id }, { state: stateParam, code: "code-1" });
  await grantScopes(fx.db, fx.org.id, fx.agent.id, [{ connectionId: done.connection.id, scope: CONNECTOR_ALL }]);
  return done.connection;
}

async function docsTools(http: typeof fetch) {
  const source = createNativeConnectorToolSource(deps(f, http));
  const ctx = await runContext(f);
  const tools = await source.tools(ctx);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const tool = (name: string) => byName.get(name) as ToolDefinition;
  return { source, ctx, tool };
}

const LINK = `https://docs.google.com/document/d/${DOC_ID}/edit?tab=t.0`;

describe("Google Docs by excerpts", () => {
  test("docs_read numbers paragraphs with indexes and gives the revision, as untrusted data", async () => {
    f = await setup();
    const { http } = googleDocsMock(["Proposta", "Valor: R$ 10 mil."]);
    await connect(f, http);
    const { ctx, tool } = await docsTools(http);
    const read = tool("google_docs_read");
    expect(read.sensitive).toBeFalsy();
    const out = await read.execute({ document: LINK }, ctx);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("revisionId: rev-1");
    expect(out.content).toContain("[2] 10–28 Valor: R$ 10 mil.");
    expect(out.content).toContain("<external_data");
    expect(out.data).toMatchObject({ documentId: DOC_ID, tabId: "t.0", revisionId: "rev-1" });
  });

  test("every edit asks with its before and after, even for an agent that never asks, and applies at that revision", async () => {
    f = await setup();
    const { http, state } = googleDocsMock(["Proposta", "Valor: R$ 10 mil por mês."]);
    await connect(f, http);
    await f.db
      .update(schema.agents)
      .set({ approvalsLevel: "never", approvalsLevelOwn: true })
      .where(eq(schema.agents.id, f.agent.id));
    const { source, ctx, tool } = await docsTools(http);
    const edit = tool("google_docs_edit");
    expect(edit.sensitive).toBe(true);
    expect(edit.rememberAs).toBe("docs_edit");
    expect(edit.ahead).toBeUndefined();
    const input = {
      document: LINK,
      revision_id: "rev-1",
      operations: [
        { type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" },
        { type: "format", find: "Proposta", heading: "HEADING_1" },
      ],
    };
    const gateway = createToolGateway({ sources: [source] });
    const asked = await gateway.invoke(ctx, {
      toolUseId: "t1",
      name: "google_docs_edit",
      input: { ...input, why: "A Ana pediu o novo valor." },
    });
    expect(asked.type).toBe("approval");
    if (asked.type !== "approval") throw new Error("no card");
    const preview = asked.approval.preview;
    expect(preview?.target).toEqual({ kind: "google_doc", title: "Plano", url: LINK, account: "ana@acme.com" });
    expect(preview?.changes.map((c) => [c.kind, c.before.text, c.after.text])).toEqual([
      ["format", "Proposta", "Proposta"],
      ["replace", "R$ 10 mil", "R$ 12 mil"],
    ]);
    expect(preview?.changes[0]?.format).toEqual({ heading: "HEADING_1" });
    expect(preview?.changes[1]?.after.tail).toBe(" por mês.\n");
    expect(state.updates).toHaveLength(0);

    // Approved, it runs the same resolution on the same revision: what Google gets is what the card showed.
    const ran = await edit.execute(input, { ...ctx, approved: true });
    expect(ran.isError).toBeFalsy();
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]?.writeControl).toEqual({ requiredRevisionId: "rev-1" });
    const applied = readDocument(state.doc).text;
    expect(applied).toBe("Proposta\nValor: R$ 12 mil por mês.\n");
    for (const c of preview?.changes ?? []) expect(applied).toContain(`${c.after.lead}${c.after.text}${c.after.tail}`);
    const [kept] = await f.db.select().from(schema.googleDocEdits);
    expect(kept).toMatchObject({
      documentId: DOC_ID,
      tabId: "t.0",
      account: "ana@acme.com",
      revisionBefore: "rev-1",
      revisionAfter: "rev-2",
    });
    expect((ran.data as { editId?: string }).editId).toBe(kept?.id);
  });

  test("an unclear excerpt is refused before any card; a document that moved elsewhere still gets one", async () => {
    f = await setup();
    const { http, editElsewhere } = googleDocsMock(["Sim.", "Sim."]);
    await connect(f, http);
    const { source, ctx } = await docsTools(http);
    const gateway = createToolGateway({ sources: [source] });
    const ask = (toolUseId: string, find: string) =>
      gateway.invoke(ctx, {
        toolUseId,
        name: "google_docs_edit",
        input: { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "delete_text", find }], why: "x" },
      });
    const ambiguous = await ask("t1", "Sim.");
    expect(ambiguous).toMatchObject({ type: "result", output: { isError: true } });
    if (ambiguous.type === "result") expect(ambiguous.output.content).toContain("appears 2 times");
    // Someone changed the document after it was read: gone from it, the excerpt is refused…
    editElsewhere(["Sim.", "O valor é 10 milhões.", "Prazo: 30 dias."]);
    expect(await ask("t2", "Não.")).toMatchObject({ type: "result", output: { isError: true } });
    // …and so is one that is now only part of a word, which nobody would have asked for.
    expect(await ask("t3", "10 mil")).toMatchObject({
      type: "result",
      output: { isError: true, data: { code: "connector.excerpt_changed" } },
    });
    expect(await f.db.select().from(schema.approvals)).toHaveLength(0);
    // Whole and once, it goes to its card as it stands now.
    const asked = await ask("t4", "30 dias");
    if (asked.type !== "approval") throw new Error("no card");
    expect(asked.approval.preview?.changes[0]?.before).toEqual({
      lead: "Sim.\nO valor é 10 milhões.\nPrazo: ",
      text: "30 dias",
      tail: ".\n",
    });
  });

  /** A card asked on the document as it stands, and its call run as approved, whatever happened in between. */
  async function askAndRun(paragraphs: string[], operations: Record<string, unknown>[], meanwhile: string[]) {
    f = await setup();
    const mock = googleDocsMock(paragraphs);
    await connect(f, mock.http);
    const { source, ctx, tool } = await docsTools(mock.http);
    const input = { document: DOC_ID, revision_id: "rev-1", operations };
    const asked = await createToolGateway({ sources: [source] }).invoke(ctx, {
      toolUseId: "t1",
      name: "google_docs_edit",
      input: { ...input, why: "A Ana pediu." },
    });
    if (asked.type !== "approval") throw new Error(`no card: ${JSON.stringify(asked)}`);
    mock.editElsewhere(meanwhile);
    const out = await tool("google_docs_edit").execute(input, { ...ctx, toolUseId: "t1", approved: true });
    return { ...mock, out, ctx, tool, text: () => readDocument(mock.state.doc).text };
  }

  test("someone writes in another paragraph while the card waits: the approved edit lands", async () => {
    const r = await askAndRun(
      ["Proposta", "Valor: R$ 10 mil por mês.", "Prazo: 30 dias."],
      [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
      ["Proposta", "Valor: R$ 10 mil por mês.", "Prazo: 45 dias, a combinar."],
    );
    expect(r.out.isError).toBeFalsy();
    expect(r.state.updates.map((u) => u.writeControl?.requiredRevisionId)).toEqual(["rev-2"]);
    expect(r.text()).toBe("Proposta\nValor: R$ 12 mil por mês.\nPrazo: 45 dias, a combinar.\n");
  });

  test("text typed before the excerpt: the edit lands where it stands now, every operation of it", async () => {
    const r = await askAndRun(
      ["Proposta", "Valor: R$ 10 mil por mês.", "Prazo: 30 dias."],
      [
        { type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" },
        { type: "insert_text", after: "30 dias", text: " úteis" },
      ],
      ["Um parágrafo novo, bem no começo.", "Proposta da Ana", "O Valor: R$ 10 mil por mês.", "Prazo: 30 dias."],
    );
    expect(r.out.isError).toBeFalsy();
    expect(r.text()).toBe(
      "Um parágrafo novo, bem no começo.\nProposta da Ana\nO Valor: R$ 12 mil por mês.\nPrazo: 30 dias úteis.\n",
    );
  });

  test.each([
    ["rewritten", "Valor: R$ 11 mil por mês."],
    ["deleted", "Valor: a combinar."],
    ["grown into another word", "Valor: R$ 10 milhões por mês."],
    ["repeated", "Valor: R$ 10 mil por mês, ou R$ 10 mil à vista."],
    ["its words now somewhere else entirely", "Desconto de R$ 10 mil."],
  ])("the excerpt itself %s while the card waits: nothing is written", async (_how, now) => {
    const r = await askAndRun(
      ["Proposta", "Valor: R$ 10 mil por mês."],
      [{ type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" }],
      ["Proposta", now],
    );
    expect(r.out).toMatchObject({ isError: true, data: { code: "connector.excerpt_changed" } });
    expect(r.out.content).toContain("nothing was written");
    expect(r.state.updates).toHaveLength(0);
    expect(r.text()).toBe(`Proposta\n${now}\n`);
    expect(await f.db.select().from(schema.googleDocEdits)).toHaveLength(0);
  });

  test("one of two excerpts changed: neither is written", async () => {
    const r = await askAndRun(
      ["Valor: R$ 10 mil.", "Prazo: 30 dias."],
      [
        { type: "replace_text", find: "R$ 10 mil", replace: "R$ 12 mil" },
        { type: "replace_text", find: "30 dias", replace: "45 dias" },
      ],
      ["Valor: R$ 10 mil.", "Prazo: 60 dias."],
    );
    expect(r.out.isError).toBe(true);
    expect(r.state.updates).toHaveLength(0);
  });

  /** Someone types right after each of the next readings, before the write that follows them. */
  function typing(http: typeof fetch, times: number, type: (n: number) => void) {
    let n = 0;
    return (async (url: string | URL, init?: RequestInit) => {
      const res = await http(url, init);
      if (String(url).includes("?includeTabsContent") && n < times) type(++n);
      return res;
    }) as unknown as typeof fetch;
  }

  test("a write that meets someone's typing reads again and lands, with their words kept", async () => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1, 1];
    const { http, state, editElsewhere } = googleDocsMock(["Um.", "Dois."]);
    await connect(f, http);
    const { ctx, tool } = await docsTools(typing(http, 2, (n) => editElsewhere([`Um${"!".repeat(n)}`, "Dois."])));
    const out = await tool("google_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out.isError).toBeFalsy();
    expect(state.sent.map((u) => u.writeControl?.requiredRevisionId)).toEqual(["rev-1", "rev-2", "rev-3"]);
    expect(readDocument(state.doc).text).toBe("Um!!\nTrês.\n");
    const kept = await f.db.select().from(schema.googleDocEdits);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ revisionBefore: "rev-3", revisionAfter: "rev-4" });
  });

  test("the typing that meets a write is in the excerpt itself: it stops there", async () => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1, 1];
    const { http, state, editElsewhere } = googleDocsMock(["Um.", "Dois."]);
    await connect(f, http);
    const { ctx, tool } = await docsTools(typing(http, 1, () => editElsewhere(["Um.", "Doisu."])));
    const out = await tool("google_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out).toMatchObject({ isError: true, data: { code: "connector.excerpt_changed" } });
    expect(state.sent).toHaveLength(1);
    expect(readDocument(state.doc).text).toBe("Um.\nDoisu.\n");
  });

  test("a document that never stops moving is given up on after a few tries, with nothing written", async () => {
    f = await setup();
    docsRetry.pausesMs = [0, 1, 1];
    const { http, state, editElsewhere } = googleDocsMock(["Um.", "Dois."]);
    await connect(f, http);
    const { ctx, tool } = await docsTools(typing(http, 99, (n) => editElsewhere([`Um ${n}.`, "Dois."])));
    const out = await tool("google_docs_edit").execute(
      { document: DOC_ID, revision_id: "rev-1", operations: [{ type: "replace_text", find: "Dois", replace: "Três" }] },
      { ...ctx, approved: true },
    );
    expect(out).toMatchObject({ isError: true, data: { code: "connector.document_moving" } });
    expect(state.sent).toHaveLength(3);
    expect(state.updates).toHaveLength(0);
    expect(readDocument(state.doc).text).toBe("Um 3.\nDois.\n");
    expect(await f.db.select().from(schema.googleDocEdits)).toHaveLength(0);
  });

  test("the Docs API turned off in the project, and a document the account can't open", async () => {
    f = await setup();
    const { http, state } = googleDocsMock(["a"]);
    await connect(f, http);
    const { ctx, tool } = await docsTools(http);
    state.refuse = {
      status: 403,
      body: {
        error: {
          code: 403,
          message:
            "Google Docs API has not been used in project 123456 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/docs.googleapis.com/overview?project=123456 then retry.",
          status: "PERMISSION_DENIED",
          details: [{ reason: "SERVICE_DISABLED" }],
        },
      },
    };
    const off = await tool("google_docs_read").execute({ document: DOC_ID }, ctx);
    expect(off.isError).toBe(true);
    expect(off.content).toContain("Google Docs API is turned off in the Google Cloud project");
    expect(off.content).toContain("Enable");
    state.refuse = {
      status: 403,
      body: { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } },
    };
    const denied = await tool("google_docs_read").execute({ document: DOC_ID }, ctx);
    expect(denied.content).toContain("Couldn't open this document with the Google account ana@acme.com");
    expect(denied.content).toContain("connect that account too");
    // A second Google account connected (a person's own, beside the team's: connecting again with the same
    // owner replaces the connection): the refusal names it and its tools.
    state.email = "ana@pessoal.com";
    state.sub = "google-sub-2";
    await connect(f, http, true);
    const { ctx: again, tool: tool2 } = await docsTools(http);
    const named = await tool2("google_docs_read").execute({ document: DOC_ID }, again);
    expect(named.content).toContain("Couldn't open this document with the Google account ana@acme.com");
    expect(named.content).toContain("ana@pessoal.com");
    expect(named.content).toMatch(/its tools start with google\w+_, e\.g\. google\w+_docs_read/);
  });

  test("docs_undo puts an edit back wherever it stands, and refuses once someone changed what it wrote", async () => {
    f = await setup();
    const { http, state, editElsewhere } = googleDocsMock(["Alfa beta.", "Gama delta."]);
    await connect(f, http);
    const { source, ctx, tool } = await docsTools(http);
    const edited = await tool("google_docs_edit").execute(
      {
        document: DOC_ID,
        revision_id: "rev-1",
        operations: [
          { type: "delete_text", find: "Alfa " },
          { type: "replace_text", find: "beta", replace: "BETA!" },
          { type: "insert_text", after: "Gama", text: " nova" },
        ],
      },
      { ...ctx, approved: true },
    );
    const editId = (edited.data as { editId: string }).editId;
    expect(readDocument(state.doc).text).toBe("BETA!.\nGama nova delta.\n");

    // The undo asks too, showing what goes back.
    const gateway = createToolGateway({ sources: [source] });
    const asked = await gateway.invoke(ctx, {
      toolUseId: "u1",
      name: "google_docs_undo",
      input: { edit_id: editId, why: "Desfazer a pedido da Ana." },
    });
    expect(asked.type).toBe("approval");
    if (asked.type !== "approval") throw new Error("no card");
    expect(asked.approval.preview?.changes.map((c) => c.after.text)).toEqual(["Alfa ", "beta", ""]);

    const undone = await tool("google_docs_undo").execute({ edit_id: editId }, { ...ctx, approved: true });
    expect(undone.isError).toBeFalsy();
    expect(state.updates.at(-1)?.writeControl?.requiredRevisionId).toBe("rev-2");
    expect(readDocument(state.doc).text).toBe("Alfa beta.\nGama delta.\n");
    const [row] = await f.db.select().from(schema.googleDocEdits);
    expect(row?.undoneAt).not.toBeNull();
    const twice = await tool("google_docs_undo").execute({ edit_id: editId }, { ...ctx, approved: true });
    expect(twice.content).toContain("already undone");

    // Another edit, then someone writes around it: its undo still takes only what it wrote.
    const edit = async (operations: Record<string, unknown>[]) => {
      const out = await tool("google_docs_edit").execute(
        { document: DOC_ID, revision_id: state.doc.revisionId, operations },
        { ...ctx, approved: true },
      );
      return (out.data as { editId: string }).editId;
    };
    const undo = (id: string) => tool("google_docs_undo").execute({ edit_id: id }, { ...ctx, approved: true });
    const second = await edit([
      { type: "insert_text", after: "Gama", text: " nova" },
      { type: "delete_text", find: "Alfa " },
    ]);
    expect(readDocument(state.doc).text).toBe("beta.\nGama nova delta.\n");
    editElsewhere(["Título da Ana", "beta. Mais uma frase.", "Gama nova delta, revisto."]);
    expect((await undo(second)).isError).toBeFalsy();
    expect(readDocument(state.doc).text).toBe("Título da Ana\nAlfa beta. Mais uma frase.\nGama delta, revisto.\n");

    // The text it wrote changed: refused, nothing written.
    const third = await edit([{ type: "replace_text", find: "delta", replace: "ômega" }]);
    editElsewhere(["Título da Ana", "Alfa beta.", "Gama ômegas, revisto."]);
    const writes = state.updates.length;
    const refused = await undo(third);
    expect(refused).toMatchObject({ isError: true, data: { code: "connector.excerpt_changed" } });
    expect(refused.content).toContain("Someone changed what this edit wrote");
    expect(state.updates).toHaveLength(writes);
    expect(readDocument(state.doc).text).toBe("Título da Ana\nAlfa beta.\nGama ômegas, revisto.\n");
  });
});
